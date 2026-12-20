'use strict';

/**
 * Playback integration for the KuGou desktop app.
 *
 * Data sources:
 *  1. Windows SMTC (via backend/smtc_bridge.py) — metadata, artwork, play/pause,
 *     and an absolute timeline if the player publishes one.
 *  2. KuGou's visible bottom player clock (via backend/kugou_ui_ocr.py) —
 *     PrintWindow captures the main window without activating it, and Windows
 *     OCR reads its "mm:ss / mm:ss" display. If UIPI denies PrintWindow (a
 *     low-integrity app reading a medium-integrity KuGou window), it falls back
 *     to BitBlt from the already-rendered window surface. When the window is
 *     not minimized, this corrects confirmed seeks and wrong track durations.
 *  3. KuGou's own KuGou.ini [PlaybackState] checkpoint — LastPlayingSongPos is
 *     only written about every 30 seconds, and the saved position lags actual
 *     playback. This remains the fallback when the window-OCR source is not
 *     available (for example when KuGou is minimized).
 *
 * We still keep a local, monotonic timeline from track start / pause / resume
 * transitions. The checkpoint file is polled every 100ms to adopt a song when
 * the app starts mid-track, to learn the lag, and to detect only unmistakable,
 * confirmed large seeks. It never lets normal checkpoint jitter move the clock.
 *
 * Nothing here reads audio, modifies KuGou, or requires a KuGou login.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const lyricsApi = require('./lyrics.js');
const coverPositions = require('./cover-positions.js');
const {fastTarget,continuousClock,phaseFrameClock,verifyTarget,sameFrame,VERIFY_MAX_AGE_MS} = require('./ocr-fast-reconcile');
const {frameReader} = require('./ocr-push-frame');

const TICK_MS = 250;
const OCR_FAST_DELIVERY_MS = 25;
const OCR_FILE_SAFETY_MS = 250;
const PIPE_UNAVAILABLE = new Set(['EPERM','EACCES','EINVAL','ENOSYS','EMFILE','EPIPE']);
const INI_POLL_MS = 100;
const CHECKPOINT_SEEK_DEVIATION_MS = 12000;
const CHECKPOINT_SEEK_CONFIRMATIONS = 2;
const CHECKPOINT_ADOPT_AHEAD_MS = 1000;
const CHECKPOINT_DEFAULT_LEAD_MS = 3000;
const CHECKPOINT_LEAD_MAX_MS = 8000;
// Read from KuGou's visible bottom player clock via backend/kugou_ui_ocr.py.
// The clock is shown as whole seconds, so centre it and only use it to correct
// confirmed discontinuities (seeks) or clearly different track durations.
// Require a full second of drift across two samples to ignore normal rounding.
const UI_CLOCK_STEP_MS = 1000;
const UI_TIME_BIAS_MS = UI_CLOCK_STEP_MS / 2;
const UI_CAPTURE_MAX_SPAN_MS = 600;
const UI_PHASE_GUARD_MS = 24;
const UI_PHASE_WINDOW_MS = 4500;
const UI_PHASE_SAMPLES = 6;
const UI_PHASE_MIN_SAMPLES = 3;
const UI_PHASE_WIDTH_MS = 460;
const UI_PHASE_MIN_ERROR_MS = 40;
const UI_PHASE_HARD_SEEK_GAP_MS = 460;
const UI_PHASE_MAX_NUDGE_MS = 160;
const UI_PHASE_PROOF_SPAN_MS = 350;
const UI_PHASE_SHORT_GAP_MS = 90;
const UI_PHASE_SHORT_WIDTH_MS = 630;
const UI_PHASE_INDEPENDENT_GAP_MS = 280;
const UI_PHASE_SMTC_SPAN_MS = 1050;
const UI_PHASE_SMTC_GAP_MS = 310;
const UI_POSITION_TOLERANCE_MS = 1000;
const UI_CONFIRM_TOLERANCE_MS = 1500;
const UI_SAMPLE_MAX_AGE_MS = 4000;
const UI_DURATION_TOLERANCE_MS = 1000;
const UI_DURATION_SMTC_TOLERANCE_MS = 2000;
const UI_DURATION_SAFETY_MS = 1000;
// Kugou's window title is an animated marquee, so the title cannot identify the
// track.  A new SMTC track can briefly coexist with the old window clock; give
// Kugou's UI a moment to catch up before trusting an OCR sample.
const UI_TRACK_SETTLE_MS = 3000;
const POSITION_JUMP_MS = 280;
// Known same-track finish-to-start boundary, not a prediction that repeat is enabled.
const RESTART_MIN_DURATION_MS = 10000;
const RESTART_TAIL_MS = 2200;
const RESTART_HEAD_MS = 1800;
const RESTART_CONFIRM_MIN_MS = 280;
const RESTART_CONFIRM_MAX_MS = 1650;
const RESTART_ECHO_MS = 850;
const RESTART_ECHO_JITTER_MS = 45;
// Windows recommends refreshing the published timeline every ~5s. A real,
// visible clock may confirm a seek when the session keeps an older anchor.
const SMTC_ACTIVE_EVIDENCE_MS = 6000;
const LYRICS_CACHE_VERSION = 5;
const LYRICS_RETRY_MS = 10000;
const STOPPED_GRACE_MS = 15000;

function nowMs() {
  return Date.now();
}

function clean(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}

function normalizeKeyPart(value) {
  return String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

function makeSongKey(track) {
  return [normalizeKeyPart(track.title), normalizeKeyPart(track.artist), normalizeKeyPart(track.album)].join('|');
}

/**
 * KuGou's SMTC metadata can be refined a moment after a song starts (most
 * commonly the featured-artist list). Those refinements must not be treated as
 * a new song: doing so resets the lyric clock to zero and only the next 30s
 * checkpoint would bring it back.
 */
function isLikelySameTrack(previous, next) {
  if (!previous || !next) return false;
  const previousTitle = normalizeKeyPart(previous.title);
  const nextTitle = normalizeKeyPart(next.title);
  if (!previousTitle || !nextTitle || previousTitle !== nextTitle) return false;
  // Same title and performer can name two distinct recordings. An empty
  // album can be filled later; two explicitly different albums are not a refinement.
  const oldAlbum = normalizeKeyPart(previous.album), newAlbum = normalizeKeyPart(next.album);
  if (oldAlbum && newAlbum && oldAlbum !== newAlbum) return false;
  const previousArtist = normalizeKeyPart(previous.artist);
  const nextArtist = normalizeKeyPart(next.artist);
  if (!previousArtist || !nextArtist || previousArtist === nextArtist) return true;
  return previousArtist.includes(nextArtist) || nextArtist.includes(previousArtist);
}

function splitTitleArtistForDisplay(title, artist) {
  return lyricsApi.splitTitleArtist(title, artist);
}

function playableRate(value) {
  // Ignore 0, missing and sentinel values. Play/pause is a separate signal.
  return Number.isFinite(value) && value >= 0.25 && value <= 4 ? value : null;
}

class PlaybackClock {
  constructor(startAt = nowMs()) {
    this.playing = false;
    this.anchorPos = 0;
    this.anchorAt = startAt;
    this.durationMs = 0;
    this.rate = 1;
    this.phaseSlew = null;
  }

  phaseOffsetAt(now) {
    const slew=this.phaseSlew;
    if (!this.playing || !slew) return 0;
    const progress=Math.max(0,Math.min(1,(now-slew.at)/slew.span));
    return slew.delta*progress;
  }

  phaseActiveAt(now) {
    return !!(this.playing && this.phaseSlew && now>=this.phaseSlew.at &&
      now<this.phaseSlew.at+this.phaseSlew.span);
  }

  phaseRateAt(now) {
    return this.phaseActiveAt(now) ? this.rate+this.phaseSlew.delta/this.phaseSlew.span : this.rate;
  }

  projectAt(now, historical=false) {
    const age=historical ? now-this.anchorAt : Math.max(0,now-this.anchorAt);
    let pos=this.anchorPos+(this.playing ? age*this.rate+this.phaseOffsetAt(now) : 0);
    if (this.durationMs>0) pos=Math.min(pos,this.durationMs);
    return Math.max(0,pos);
  }

  positionAt(now = nowMs()) {
    return Math.round(this.projectAt(now));
  }

  slewPhase(delta,now=nowMs()) {
    if (!this.playing || !Number.isFinite(delta) || !delta) return false;
    const adjust=Math.max(-120,Math.min(120,delta));
    // At half or quarter speed, a negative nudge must likewise remain a
    // positive slope. Re-anchor without moving the projected position.
    const span=Math.max(500,Math.abs(adjust)/(.20*this.rate));
    this.anchorPos=this.projectAt(now);
    this.anchorAt=now;
    this.phaseSlew={at:now,span,delta:adjust};
    return true;
  }

  setPlaying(playing, now = nowMs()) {
    if (this.playing === playing) return;
    const pos = this.positionAt(now);
    this.playing = playing;
    this.anchorPos = pos;
    this.anchorAt = now;
    this.phaseSlew = null;
  }

  reset(pos = 0, at = nowMs(), playing = false) {
    this.anchorPos = Math.max(0, Number(pos) || 0);
    this.anchorAt = at;
    this.playing = !!playing;
    this.durationMs = 0;
    this.rate = 1;
    this.phaseSlew = null;
  }

  setRate(value, at = nowMs()) {
    const rate = playableRate(value);
    if (rate === null || rate === this.rate) return false;
    this.anchorPos = this.positionAt(at);
    this.anchorAt = at;
    this.rate = rate;
    this.phaseSlew = null;
    return true;
  }

  sync(pos, at = nowMs(), playing = null) {
    this.anchorPos = Math.max(0, Number(pos) || 0);
    this.anchorAt = Number(at) || nowMs();
    this.phaseSlew = null;
    if (playing !== null) this.playing = !!playing;
  }

  setDuration(durationMs) {
    const d = Math.max(0, Number(durationMs) || 0);
    if (d > 0) this.durationMs = d;
  }
}

/**
 * Reconcile KuGou.ini checkpoints with the local playback clock.
 *
 * The checkpoint file is sparse (~30s) and its position is consistently behind
 * the visible KuGou timeline by a few seconds, with a few seconds of jitter.
 * The local clock is the primary timeline. Checkpoints are used to:
 *  - adopt an already-playing song when the app starts mid-track;
 *  - measure that write-delay offset so adoption/seek targets are not behind;
 *  - detect only large, repeated deviations (a real seek) while leaving normal
 *    playback completely alone.
 */
class IniCheckpointSync {
  constructor() {
    this.reset();
  }

  reset() {
    this.songKey = null;
    this.position = null;
    this.localAt = 0;
    this.leadMs = 0;
    this.clearPendingSeek();
  }

  clearPendingSeek() {
    this.seekDirection = 0;
    this.seekConfirmations = 0;
  }

  observe(songKey, position, localAt, playing = true, allowAdoption = true) {
    if (this.songKey === songKey && this.position === position) return null;

    if (this.songKey !== songKey || this.position === null) {
      this.clearPendingSeek();
      // If the checkpoint is ahead of the fresh local clock, the app probably
      // started (or reconnected) while this song was already playing. Adopt it
      // with the known KuGou checkpoint write-delay compensation. While paused,
      // that delay is not observable, so avoid jumping ahead of the paused UI.
      if (allowAdoption && position > localAt + CHECKPOINT_ADOPT_AHEAD_MS) {
        this.leadMs = playing ? CHECKPOINT_DEFAULT_LEAD_MS : 0;
        const target = position + this.leadMs;
        this.songKey = songKey;
        this.position = position;
        this.localAt = target;
        return { sync: true, position: target, leadMs: this.leadMs, first: true, adopted: true };
      }
      // Normal track start: keep the local timeline running from zero. Remember
      // how far KuGou's checkpoint trails it for adoption/seek targets.
      this.leadMs = playing ? Math.min(CHECKPOINT_LEAD_MAX_MS, Math.max(0, localAt - position)) : 0;
      this.songKey = songKey;
      this.position = position;
      this.localAt = localAt;
      return { sync: false, position: localAt, leadMs: this.leadMs, first: true, adopted: false };
    }

    // Compare the checkpoint's position (plus the learned save lag) with the
    // continuously running local clock. Normal KuGou save-lag jitter is a few
    // seconds and must NOT move the local clock. Only a large difference that
    // persists across consecutive checkpoints is treated as a real seek.
    const lead = playing ? this.leadMs : 0;
    const deviation = position + lead - localAt;
    const direction = Math.abs(deviation) >= CHECKPOINT_SEEK_DEVIATION_MS
      ? Math.sign(deviation)
      : 0;
    let sync = false;
    let target = null;

    if (direction !== 0) {
      if (direction === this.seekDirection) {
        this.seekConfirmations += 1;
      } else {
        this.seekDirection = direction;
        this.seekConfirmations = 1;
      }
      if (this.seekConfirmations >= CHECKPOINT_SEEK_CONFIRMATIONS) {
        sync = true;
        // Saved positions can lag moving playback, but a pause does not move.
        target = Math.max(0, position + lead);
      }
    } else {
      this.clearPendingSeek();
      // Steady playback: keep refining how late KuGou's saved positions are.
      if (playing) {
        const sampleLead = Math.min(CHECKPOINT_LEAD_MAX_MS, Math.max(0, localAt - position));
        this.leadMs += (sampleLead - this.leadMs) * 0.5;
      }
    }

    this.songKey = songKey;
    this.position = position;
    this.localAt = sync ? target : localAt;
    if (sync) this.clearPendingSeek();
    return { sync, position: target, leadMs: this.leadMs, mismatch: deviation, first: false, adopted: false };
  }
}

// At an explicit, unchanged playback rate, position = epoch * rate + phase.
// A whole-second displayed value bounds that phase, rather than revealing the
// unknown fraction. Keep the capture interval and a small frame allowance.
function ocrPhase(sample, observedAt, now, rate) {
  const start = sample.captureStartAt;
  const end = sample.captureEndAt;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < observedAt ||
      start > observedAt || end - start > UI_CAPTURE_MAX_SPAN_MS ||
      start <= 0 || end > now + UI_PHASE_GUARD_MS) return null;
  return {
    seenAt: observedAt,
    durationMs: Number(sample.durationMs) || 0,
    low: sample.positionMs - (end + UI_PHASE_GUARD_MS) * rate,
    high: sample.positionMs + UI_CLOCK_STEP_MS - (start - UI_PHASE_GUARD_MS) * rate,
  };
}

function sharedOcrPhase(samples) {
  if (!samples.length) return null;
  const low = Math.max(...samples.map(sample => sample.low));
  const high = Math.min(...samples.map(sample => sample.high));
  return low <= high ? {low, high} : null;
}

/**
 * A natural displayed one-second edge lies between the final real capture of
 * the older value and the first real capture of the next value. These are
 * worker monotonic timestamps: redraw latency is not transport audio latency.
 * Reuse the original phase intersection/guard, but take only tightly bracketed
 * consecutive second edges and make a small clock adjustment, never a seek.
 */
class UiVisiblePhase {
  constructor() { this.reset(); }

  reset() { this.key=null; this.edges=[]; }

  observe(sample, {now,rate=1,playing=false,smtcCurrent=false,clockPosition=0,key}={}) {
    if (!playing || smtcCurrent || !key || !playableRate(rate)) {
      this.reset();
      return null;
    }
    if (key!==this.key) { this.reset(); this.key=key; }
    const e=sample?.phaseEdge;
    const p=sample?.positionMs;
    if (sample?.stage!=='digits' || !Number.isSafeInteger(p) || p<1000 || p%UI_CLOCK_STEP_MS ||
        !e || e.previousPositionMs+UI_CLOCK_STEP_MS!==p) {
      if (Number.isFinite(p) && p!==this.edges.at(-1)?.position) this.edges=[];
      return null;
    }
    const a=e.previousStartMonoMs,b=e.previousEndMonoMs,c=e.startMonoMs,d=e.endMonoMs;
    const stamp=sample.captureStartAt, capEnd=sample.captureEndAt;
    if (![a,b,c,d,stamp,capEnd,now,clockPosition].every(Number.isFinite) ||
        a<0 || a>b || b>c || c>d || d-a>135 || b-a>90 || d-c>90 ||
        stamp>now+UI_PHASE_GUARD_MS || now-stamp>450 ||
        Math.abs((capEnd-stamp)-(d-c))>20) {
      this.edges=[];
      return null;
    }
    const offset=stamp-c;
    const mid=(a+d)/2;
    const edge={position:p,rate,offset,mid,bracketMs:d-a,
      low:p-(d+offset+UI_PHASE_GUARD_MS)*rate,
      high:p-(a+offset-UI_PHASE_GUARD_MS)*rate};
    const last=this.edges.at(-1);
    if (last && p===last.position) return null; // no reused frame counts as a second edge
    if (last && (p!==last.position+UI_CLOCK_STEP_MS || mid<=last.mid || rate!==last.rate ||
        Math.abs(offset-last.offset)>15 || Math.abs((mid-last.mid)-UI_CLOCK_STEP_MS/rate)>160)) this.edges=[];
    this.edges=[...this.edges,edge].slice(-3);
    if (this.edges.length<2) return null;
    const bounds=sharedOcrPhase(this.edges);
    if (!bounds) { this.edges=[edge]; return null; }
    const phase=clockPosition-now*rate;
    if (phase>=bounds.low-12 && phase<=bounds.high+12) return null;
    const difference=(bounds.low+bounds.high)/2-phase;
    if (Math.abs(difference)>720) { this.edges=[]; return null; }
    const deltaMs=Math.max(-120,Math.min(120,difference));
    return {positionMs:clockPosition+deltaMs,deltaMs,bracketMs:edge.bracketMs};
  }
}

class UiTimeSync {
  constructor() {
    this.reset(0);
  }

  reset(now = 0) {
    this.trackAdopted = false;
    this.lastGoodAt = 0;
    this.lastObservedAt = 0;
    this.rate = 1;
    this.discardPending(now);
  }

  discardPending(now = this.lastObservedAt) {
    this.candidate = null;
    this.durationCandidate = null;
    this.initialCandidate = null;
    this.phaseSamples = [];
    this.lastObservedAt = Math.max(this.lastObservedAt, Number(now) || 0);
  }

  _confirmedPosition(previous, observed, now, playing, positionMs, currentPosition, fallback) {
    this.phaseSamples = [];
    if (!playing) {
      if (previous.positionMs !== positionMs) return undefined;
      // Displaying 0:07 does not contradict a precise 7.95s pause.
      return currentPosition >= positionMs && currentPosition < positionMs + UI_CLOCK_STEP_MS
        ? currentPosition : fallback;
    }
    if (previous?.phase && observed.phase) {
      const common = sharedOcrPhase([previous.phase, observed.phase]);
      if (!common) return undefined;
      this.phaseSamples = [previous.phase, observed.phase];
      const elapsed = now * observed.rate;
      const currentPhase = currentPosition - elapsed;
      // Evidence inside the overlap is more precise than guessing its centre.
      if (currentPhase >= common.low && currentPhase <= common.high) return currentPosition;
      return elapsed + (common.low + common.high) / 2;
    }
    // Older fixtures/bridges carried a midpoint only. Preserve their existing
    // coarse calibration rather than pretending we know their capture window.
    return fallback;
  }

  /**
   * Follow a contiguous run of capture intervals, not a run of "bad" readings.
   * After a short seek one frame may contradict the old clock while the next
   * still includes it (whole-second rounding). The intersection of all the
   * new frames can contradict it even when no two individual midpoints do.
   */
  _runningPhase(observed, now, currentPosition, {smtcCurrent, preservePreciseClock}) {
    const rate = observed.rate;
    const recent = this.phaseSamples.filter(value =>
      observed.observedAt - value.seenAt <= UI_PHASE_WINDOW_MS &&
      (!value.durationMs || !observed.phase.durationMs ||
        Math.abs(value.durationMs - observed.phase.durationMs) <= UI_DURATION_TOLERANCE_MS));
    let samples = [...recent, observed.phase].slice(-UI_PHASE_SAMPLES);
    let bounds = sharedOcrPhase(samples);
    // A new timing segment follows a scrub, pause or a bad OCR frame. The
    // longest compatible suffix prevents one misread from dragging the clock,
    // without throwing out an otherwise useful rounded frame after a seek.
    while (!bounds && samples.length > 1) {
      samples = samples.slice(1);
      bounds = sharedOcrPhase(samples);
    }
    this.phaseSamples = samples;
    const phase = currentPosition - now * rate;
    const gap = Math.max(bounds.low - phase, phase - bounds.high);
    if (gap <= UI_PHASE_MIN_ERROR_MS) {
      this.lastGoodAt = observed.observedAt;
      if (preservePreciseClock) return null;
    }
    const span = observed.observedAt - samples[0].seenAt;
    const width = bounds.high - bounds.low;
    const midpoint = now * rate + (bounds.low + bounds.high) / 2;
    const witnesses = samples.filter(value =>
      Math.max(value.low - phase, phase - value.high) >= UI_PHASE_INDEPENDENT_GAP_MS).length;
    if (smtcCurrent) {
      // A genuine current Windows anchor wins normal rounding and a lone
      // bad frame. Three independent post-anchor observations of a new
      // trajectory may disprove it without waiting a fixed six seconds.
      if (samples.length < 3 || witnesses < 2 || span < UI_PHASE_SMTC_SPAN_MS ||
          gap <= UI_PHASE_SMTC_GAP_MS || width > UI_PHASE_SHORT_WIDTH_MS) return null;
    } else {
      if (samples.length < 2 || span < UI_PHASE_PROOF_SPAN_MS) return null;
      if (gap < UI_PHASE_HARD_SEEK_GAP_MS || witnesses < 2) {
        const short = width <= UI_PHASE_SHORT_WIDTH_MS &&
          gap >= UI_PHASE_SHORT_GAP_MS;
        if (samples.length < UI_PHASE_MIN_SAMPLES || (!short && width > UI_PHASE_WIDTH_MS) ||
            Math.abs(midpoint - currentPosition) <= UI_PHASE_MIN_ERROR_MS) return null;
        // A short correction may be real scrubbing or merely the uncertainty
        // of a rounded digit. Smooth it; don't retrigger line animations.
        const nudge = Math.max(-UI_PHASE_MAX_NUDGE_MS, Math.min(UI_PHASE_MAX_NUDGE_MS, midpoint - currentPosition));
        this.lastGoodAt = observed.observedAt;
        return {positionMs: currentPosition + nudge};
      }
    }

    this.lastGoodAt = observed.observedAt;
    return {positionMs: midpoint, seek: true};
  }

  _pausedRange(observed, currentPosition, smtcCurrent) {
    const {positionMs, observedAt} = observed;
    if (currentPosition >= positionMs && currentPosition < positionMs + UI_CLOCK_STEP_MS) {
      this.lastGoodAt = observedAt;
      this.candidate = null;
      return null;
    }
    const previous = this.candidate;
    const consecutive = previous && !previous.playing && previous.positionMs === positionMs
      ? previous.consecutive + 1 : 1;
    const firstSeenAt = consecutive > 1 ? previous.firstSeenAt : observedAt;
    this.candidate = {...observed, consecutive, firstSeenAt};
    if (consecutive < (smtcCurrent ? 3 : 2)) return null;
    // No claim of millisecond precision while paused: the display only gives
    // us the second. Do not move at all when the exact clock fits that second.
    if (smtcCurrent && observedAt - firstSeenAt < UI_PHASE_SMTC_SPAN_MS) return null;
    this.lastGoodAt = observedAt;
    this.candidate = null;
    return {positionMs: observed.uiAtSample, seek: true};
  }

  isFresh(now) {
    return this.lastGoodAt > 0 && now - this.lastGoodAt <= UI_SAMPLE_MAX_AGE_MS;
  }

  /**
   * Turn OCR samples from KuGou's own bottom bar into rare clock corrections.
   * Returns { positionMs, durationMs } only for confirmed changes. positionMs
   * is the target at "now", not at the (possibly older) capture instant.
   */
  observe(sample, context = {}) {
    if (!sample || !sample.ok || !context) return null;
    const observedAt = Number(sample.observedAt) || 0;
    const now = Number(context.now) || 0;
    const positionMs = sample.positionMs;
    if (!Number.isFinite(positionMs) || positionMs < 0) return null;
    if (!observedAt || observedAt <= this.lastObservedAt) return null;
    if (observedAt > now + 1000) return null;
    if (now - observedAt > UI_SAMPLE_MAX_AGE_MS) {
      this.discardPending(observedAt);
      return null;
    }
    if (observedAt - this.lastObservedAt > UI_SAMPLE_MAX_AGE_MS) this.discardPending();
    this.lastObservedAt = observedAt;

    const playing = !!context.playing;
    const rate = playableRate(context.playbackRate) || 1;
    if (rate !== this.rate) {
      this.discardPending();
      this.rate = rate;
    }
    const currentPosition = Math.max(0, Number(context.clockPosition) || 0);
    const knownDuration = Math.max(0, Number(context.knownDurationMs) || 0);
    const uiDuration = Number(sample.durationMs) || 0;
    const uiAtSample = positionMs + UI_TIME_BIAS_MS;
    const uiAtNow = uiAtSample + (playing ? Math.max(0, now - observedAt) * rate : 0);
    const phase = ocrPhase(sample, observedAt, now, rate);
    const observed = {observedAt, uiAtSample, positionMs, phase, playing, rate};
    const result = {};

    if (uiDuration > 0) {
      const difference = Math.abs(uiDuration - knownDuration);
      if (knownDuration > 0 && difference <= UI_DURATION_TOLERANCE_MS) {
        this.durationCandidate = null;
      } else if (
        this.durationCandidate &&
        Math.abs(uiDuration - this.durationCandidate.durationMs) <= 1000
      ) {
        result.durationMs = uiDuration;
        this.durationCandidate = null;
      } else {
        this.durationCandidate = { durationMs: uiDuration };
      }
    }

    if (!this.trackAdopted) {
      // Align once to the live window clock when a track (or the OCR source)
      // first becomes available.  This removes a persistent sub-2s offset that
      // the normal dead zone around the whole-second display would keep.
      const previous = this.initialCandidate;
      const expectedNow = previous
        ? previous.uiAtSample +
          (previous.playing && playing ? Math.max(0, now - previous.observedAt) * rate : 0)
        : 0;
      const consistent =
        previous &&
        previous.playing === playing &&
        Math.abs(uiAtNow - expectedNow) <= UI_CONFIRM_TOLERANCE_MS;
      if (consistent) result.positionMs = this._confirmedPosition(previous, observed, now, playing, positionMs, currentPosition, uiAtNow);
      if (result.positionMs !== undefined) {
        this.trackAdopted = true;
        this.initialCandidate = null;
        this.lastGoodAt = observedAt;
      } else {
        this.initialCandidate = observed;
      }
      this.candidate = null;
    } else if (!playing) {
      Object.assign(result, this._pausedRange(observed, currentPosition, !!context.smtcCurrent));
    } else if (phase) {
      this.candidate = null;
      Object.assign(result, this._runningPhase(observed, now, currentPosition, context));
    } else if (!context.smtcCurrent) {
      // Older bridge payloads lack capture bounds. Keep the coarser
      // independent-sample logic; do not let it challenge a fresh SMTC anchor.
      const drift = uiAtNow - currentPosition;
      const coarseSeek = Math.abs(drift) >= UI_POSITION_TOLERANCE_MS;
      if (coarseSeek) {
        const previous = this.candidate;
        const sameDirection = previous && Math.sign(previous.drift) === Math.sign(drift);
        const expectedNow = previous
          ? previous.uiAtSample +
            (previous.playing && sameDirection ? Math.max(0, now - previous.observedAt) * rate : 0)
          : 0;
        const consistent =
          previous &&
          sameDirection &&
          previous.playing === playing &&
          Math.abs(uiAtNow - expectedNow) <= UI_CONFIRM_TOLERANCE_MS;
        if (consistent) result.positionMs = this._confirmedPosition(previous, observed, now, playing, positionMs, currentPosition, uiAtNow);
        if (result.positionMs !== undefined) {
          result.seek = true;
          this.candidate = null;
          this.lastGoodAt = observedAt;
        } else {
          this.candidate = {...observed, drift};
          this.phaseSamples = [];
        }
      } else {
        this.candidate = null;
        this.lastGoodAt = observedAt;
        this.phaseSamples = [];
      }
    }

    if (result.positionMs === undefined && result.durationMs === undefined) return null;
    return result;
  }
}

class KugouIniReader {
  constructor(overridePath) {
    this.overridePath = overridePath || '';
    this.cachePath = '';
    this.candidates = this._candidates();
    this.notifiedMissing = false;
  }

  _candidates() {
    const base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const list = [];
    if (this.overridePath) list.push(this.overridePath);
    for (const dir of ['KuGou8', 'KuGou', 'KuGou9', 'Kugou8']) {
      list.push(path.join(base, dir, 'KuGou.ini'));
    }
    return Array.from(new Set(list));
  }

  findPath() {
    if (this.cachePath) {
      try {
        fs.accessSync(this.cachePath, fs.constants.R_OK);
        return this.cachePath;
      } catch {
        this.cachePath = '';
      }
    }
    for (const candidate of this.candidates) {
      try {
        if (fs.statSync(candidate).isFile()) {
          this.cachePath = candidate;
          return candidate;
        }
      } catch { /* next */ }
    }
    return '';
  }

  read() {
    const p = this.findPath();
    if (!p) return null;
    let buf;
    let stat;
    try {
      stat = fs.statSync(p);
      buf = fs.readFileSync(p);
    } catch {
      return null;
    }
    // KuGou writes its ini as UTF-16LE (with or without BOM).
    let text = buf.toString('utf16le');
    // Detect the rare case where an older KuGou build wrote UTF-8.
    if (!/\[PlaybackState\]/i.test(text)) {
      const utf8 = buf.toString('utf8');
      if (/\[PlaybackState\]/i.test(utf8)) text = utf8;
    }
    const sectionMatch = /\[PlaybackState\]([\s\S]*?)(?=\r?\n\[|$)/i.exec(text);
    if (!sectionMatch) return null;
    const section = sectionMatch[1];
    const posMatch = /^LastPlayingSongPos=(-?\d+)\s*$/im.exec(section);
    const titleMatch = /^LastPlayingTitleName=(.*)$/im.exec(section);
    return {
      path: p,
      position: posMatch ? Number(posMatch[1]) : null,
      title: titleMatch ? titleMatch[1].trim() : '',
      mtimeMs: stat.mtimeMs,
      order: (posMatch && titleMatch ? 1 : 0) + (posMatch ? 1 : 0) + (titleMatch ? 1 : 0),
    };
  }
}

function iniTitleMatchesSong(iniTitle, track) {
  if (!iniTitle || !track) return false;
  const text = clean(iniTitle).normalize('NFKC');
  const title = normalizeKeyPart(track.title);
  const artist = normalizeKeyPart(track.artist);
  if (!title || !text) return false;
  if (normalizeKeyPart(text) === title) return true;
  // KuGou also writes "Artist - Title". Compare the entire title, not a
  // substring ("Bus" is not "Last Bus"), preserving dashes in the title.
  for (const delimiter of text.matchAll(/\s+[-–—]\s+/gu)) {
    if (normalizeKeyPart(text.slice(delimiter.index + delimiter[0].length)) !== title) continue;
    const prefix = text.slice(0, delimiter.index);
    if (!artist || normalizeKeyPart(prefix) === artist ||
        prefix.split(/[、,，&;；/]/u).some(name => normalizeKeyPart(name) === artist)) return true;
  }
  return false;
}

class LyricsDiskCache {
  constructor(cacheDir) {
    this.dir = path.join(cacheDir, 'lyrics');
    this.memory = new Map();
  }

  _key(track) {
    return crypto
      .createHash('sha1')
      .update(
        `${normalizeKeyPart(track.title)}|${normalizeKeyPart(track.artist)}|${normalizeKeyPart(track.album)}`
      )
      .digest('hex');
  }

  _path(track) {
    return path.join(this.dir, `${this._key(track)}.json`);
  }

  get(track, onNotice, onLegacy) {
    const key = this._key(track);
    try {
      const record = this.memory.has(key)
        ? this.memory.get(key) : JSON.parse(fs.readFileSync(this._path(track), 'utf8'));
      if (record?.version !== LYRICS_CACHE_VERSION) {
        if (record?.version === 4) {
          // Older records predate the guarded fallback and don't say which
          // candidate finally supplied the words. Keep the file, retry the
          // automatic match once; manually assigned files are separate.
          lyricsApi.usableAutomaticLyrics(record.result, onNotice);
          if (typeof onLegacy === 'function') onLegacy();
        }
        return null;
      }
      const result = lyricsApi.usableAutomaticLyrics(record.result, onNotice);
      if (!result) return null;
      const usable = {...record, result};
      this.memory.set(key, usable);
      return usable;
    } catch {
      return null;
    }
  }

  set(track, record) {
    const key = this._key(track);
    record.version = LYRICS_CACHE_VERSION;
    record.fetchedAt = record.fetchedAt || nowMs();
    this.memory.set(key, record);
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(this._path(track), JSON.stringify(record), 'utf8');
    } catch { /* a cache miss later is harmless */ }
  }

  delete(track) {
    this.memory.delete(this._key(track));
    try {
      fs.unlinkSync(this._path(track));
    } catch { /* ignore */ }
  }
}

class PlayerService extends EventEmitter {
  /**
   * @param {object} options
   * @param {string} options.pythonPath
   * @param {string} options.bridgePath
   * @param {string} options.cacheDir
   * @param {string} [options.iniPath]
   * @param {string} [options.log]
   */
  constructor(options = {}) {
    super();
    this.options = options;
    this.pythonPath = options.pythonPath || 'python';
    this.bridgePath = options.bridgePath;
    this.log = typeof options.log === 'function' ? options.log : () => {};
    this.cacheDir = options.cacheDir || path.join(os.tmpdir(), 'kugou-lyric-window');
    this.cache = new LyricsDiskCache(this.cacheDir);
    this.stateFile = path.join(this.cacheDir, `bridge-state-${process.pid}.json`);
    this.uiStateFile = path.join(this.cacheDir, `ui-state-${process.pid}.json`);
    this.uiFastFile = path.join(this.cacheDir, `ui-fast-${process.pid}.json`);
    this.uiFastPollTimer = null;
    this.uiPushHealthy = false;
    this.uiPushUnavailable = options.ocrPush===false;
    this.uiPushDetach = null;
    this.uiEarlyPush = null;
    this.uiFastInFlight = false;
    this.uiFastStat = new Map();
    this.uiFastSeen = 0;
    this.uiSlowSeen = 0;
    this.uiSurface = 0;
    this.uiHardObservedAt = 0;
    this.uiHardRevision = 0;
    this.uiVerifyFile = path.join(this.cacheDir, `ui-verify-${process.pid}.json`);
    this.uiRun = '';
    this.uiGeneration = 0;
    this.uiPendingFast = null;
    this.uiLastFast = null;
    this.uiVerifier = null;
    this.lastUiVerifyHash = '';
    this.bridgeLogFile = path.join(this.cacheDir, 'bridge.log');
    this.lastBridgeHash = '';
    this.lastBridgeSequence = 0;
    this.lastUiHash = '';

    this.clock = new PlaybackClock();
    this.iniReader = new KugouIniReader(options.iniPath);
    this.bridge = null;
    this.bridgeReady = false;
    this.bridgeError = '';
    this.bridgeRestartDelay = 1500;
    this.bridgeRestartTimer = null;

    this.smct = null;
    this.rawStatus = 'idle';
    this.rawNote = '';
    this.lastBridgeStatus = '';
    this.missingTitleSince = 0;
    this.track = null;
    this.trackRevision = 0;
    this.timelineReliable = false;
    this.smtcTimelineAt = 0;
    this.smtcReceivedAt = 0;
    this.smtcEvidenceAt = 0;
    this.ocrSeekAt = 0;
    this.smtcEverAligned = false;
    this.playbackChangedAt = 0;
    this.positionRevision = 0;
    this.restartCandidate = null;
    this.restartFence = null;
    this.lastSmtcPositionMs = null;
    this.stoppedSince = 0;

    this.coverBuffer = null;
    this.coverMime = '';
    this.coverVersion = '';
    this.coverKey = '';
    this.coverTrackKey = '';
    this.coverFetchToken = 0;
    this.highResCoverFor = '';
    this.smctCoverHash = '';

    this.lyricsView = {
      songKey: '',
      status: 'idle',
      lines: [],
      source: '',
      format: '',
      hasWordTiming: false,
      message: '',
    };

    this.currentLyrics = null;
    this.currentSongInfo = null;
    this.actualDurationMs = 0;
    this.recordingRetryDone = false;
    this.fetchToken = 0;
    this.abortController = null;
    this.lyricsRetryTimer = null;
    this.lyricsRetryCount = 0;
    this.stoppedTimer = null;

    this.iniSync = new IniCheckpointSync();
    this.uiSync = new UiTimeSync();
    this.uiVisiblePhase = new UiVisiblePhase();
    this.uiEverHadTrack = false;
    this.uiSettleUntil = 0;
    this.uiSourceLogged = '';
    this.uiLastError = '';
    this.iniTimer = null;
    this.lastStateSignature = '';
    this.ticker = null;
    this.started = false;
    this.retryingBridge = false;
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.ticker = setInterval(() => this._tick(), TICK_MS);
    this._setFastPoll(false);
    // KuGou.ini only gets new positions every ~30s, but watching it at 10Hz
    // makes seek checkpoints (and any future faster KuGou writer) take effect
    // immediately instead of waiting for the 250ms UI tick.
    this.iniTimer = setInterval(() => {
      if (this.started && this.track) this._tryApplyIni();
    }, INI_POLL_MS);
    this._spawnBridge();
  }

  stop() {
    this.started = false;
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
    if (this.uiFastPollTimer) clearInterval(this.uiFastPollTimer);
    this.uiFastPollTimer = null;
    this.uiPushHealthy = false;
    this.uiEarlyPush = null;
    this.uiRun = '';
    this.uiPendingFast = null;
    if (this.iniTimer) clearInterval(this.iniTimer);
    this.iniTimer = null;
    this._stopRetryTimer();
    if (this.bridgeRestartTimer) clearTimeout(this.bridgeRestartTimer);
    this.bridgeRestartTimer = null;
    this._abortFetch();
    this._killBridge();
  }

  getCover() {
    if (this.track && this.coverTrackKey !== this.track.songKey) {
      return {buffer:null,mime:'',version:'',key:''};
    }
    return {
      buffer: this.coverBuffer,
      mime: this.coverMime || 'image/jpeg',
      version: this.coverVersion,
      key: this.coverKey || this.coverVersion,
    };
  }

  getPlayerState(now = nowMs()) {
    let status = 'idle';
    if (this.track) {
      status = this.rawStatus === 'playing' ? 'playing' : 'paused';
    }
    return {
      songKey: this.track ? this.track.songKey : '',
      // Keep the live songKey stable for animation and playback timing; local
      // storage can use metadata that arrived after the first media-session poll.
      localLyricsKey: this.track ? makeSongKey(this.track) : '',
      title: this.track ? this.track.title : '',
      artist: this.track ? this.track.artist : '',
      album: this.track ? this.track.album : '',
      status,
      connected: this.bridgeReady,
      connectionError: this.bridgeReady ? '' : this.bridgeError || '',
      positionMs: this.track ? this.clock.positionAt(now) : 0,
      positionSampledAt: now,
      playbackRate: this.track ? this.clock.rate : 1,
      phaseAdjusting: !!this.track && this.clock.phaseActiveAt(now),
      phaseRate: this.track ? this.clock.phaseRateAt(now) : 1,
      clockProvisional: !!this.uiPendingFast && now < this.uiPendingFast.until &&
        this.uiPendingFast.key===this._uiTransactionKey(),
      clockSource: this._hasCurrentSmtc(now) ? 'smtc' :
        (this.track && this.uiSync.isFresh(now) ? 'ocr' : 'estimate'),
      positionRevision: this.positionRevision,
      restartPositionRevision: this.restartFence?.revision ?? null,
      trackRevision: this.trackRevision,
      durationMs: this.track ? this.clock.durationMs || Number(this.track.knownDurationMs) || 0 : 0,
      durationKnown: !!this.track && this.clock.durationMs > 0,
      coverVersion: this.coverVersion,
      coverKey: this.coverKey || this.coverVersion,
      hasCover: !!this.coverBuffer,
      note: this.track ? this.rawNote : (this.rawNote || '打开酷狗音乐，播放一首歌'),
      source: 'kugou',
    };
  }

  getLyricsState() {
    return this.lyricsView;
  }

  _emitPlayer(force = false) {
    if (!this.started && !force) return;
    this._syncCoverKeyFromMatch();
    const now = nowMs();
    const state = this.getPlayerState(now);
    // Always emit on ticks: the renderer uses positionMs to keep a smooth clock.
    this.emit('player', state);
  }

  /**
   * Derive the artwork identity from the matched KuGou cover URL once a cover
   * is on screen. This lets every song that shares the same album artwork use
   * one remembered pan position, even before a high-resolution fetch completes.
   */
  _syncCoverKeyFromMatch() {
    if (!this.coverBuffer) return;
    const trackKey = this.track ? this.track.songKey : '';
    if (!trackKey || this.coverTrackKey !== trackKey) return;
    const info = this.currentSongInfo;
    if (!info || !info.coverUrl) return;
    if (!lyricsApi.albumsCompatible(this.track ? this.track.album || '' : '', info.album || '')) return;
    const key = coverPositions.coverKeyFor('', info.coverUrl);
    if (key) this.coverKey = key;
  }

  _emitLyrics(payload) {
    this.lyricsView = {
      songKey: payload.songKey || '',
      trackRevision: this.trackRevision,
      status: payload.status || 'idle',
      lines: Array.isArray(payload.lines) ? payload.lines : [],
      source: payload.source || '',
      format: payload.format || '',
      hasWordTiming: !!payload.hasWordTiming,
      message: payload.message || '',
    };
    this.emit('lyrics', this.lyricsView);
  }

  _setFastPoll(healthy) {
    if (!this.started || (this.uiFastPollTimer && this.uiPushHealthy===healthy)) return;
    if (this.uiFastPollTimer) clearInterval(this.uiFastPollTimer);
    this.uiPushHealthy=healthy;
    this.uiFastPollTimer=setInterval(()=>{
      if (this.started) return this._pollFastUi().catch(err=>this.log('[player] fast OCR:',err.message));
    },healthy?OCR_FILE_SAFETY_MS:OCR_FAST_DELIVERY_MS);
  }

  _detachOcrPush() {
    const detach=this.uiPushDetach;
    this.uiPushDetach=null;
    this.uiEarlyPush=null;
    if (detach) detach();
  }

  _acceptOcrPush(sample,verifier,now) {
    const activeEpoch=this.smct?.uiEpoch || 0;
    const plausible=p=>p && p.uiRun===this.uiRun && p.uiEpoch>=activeEpoch;
    if (!plausible(sample) && !plausible(verifier)) return;
    if (this.bridgeReady && activeEpoch && (!sample || sample.uiEpoch<=activeEpoch) &&
        (!verifier || verifier.uiEpoch<=activeEpoch)) {
      this._receiveFastStages(sample,verifier,now);
      return;
    }
    // A restarted bridge can already push while its new Window media identity
    // has not reached the ordinary 250ms SMTC read. Hold at most one current
    // pair briefly; no push can establish an unrelated media session by itself.
    const old=this.uiEarlyPush?.until>=now && this.uiEarlyPush.run===this.uiRun ? this.uiEarlyPush : null;
    const newer=(a,b)=>!plausible(a)?b:(!plausible(b)||a.uiEpoch>b.uiEpoch||
      (a.uiEpoch===b.uiEpoch && a.generation>=b.generation)?a:b);
    this.uiEarlyPush={run:this.uiRun,until:old?.until??(now+420),
      sample:newer(sample,old?.sample),verifier:newer(verifier,old?.verifier)};
  }

  _drainEarlyOcrPush(now=nowMs()) {
    const p=this.uiEarlyPush;
    if (!p || !this.bridgeReady || !this.smct?.uiEpoch) return;
    if (p.until<now || p.run!==this.uiRun) {
      this.uiEarlyPush=null;
      return;
    }
    const epoch=this.smct.uiEpoch;
    const sample=p.sample?.uiEpoch===epoch?p.sample:null;
    const verifier=p.verifier?.uiEpoch===epoch?p.verifier:null;
    if (sample || verifier) this._receiveFastStages(sample,verifier,now);
    if ((p.sample?.uiEpoch||0)<=epoch) p.sample=null;
    if ((p.verifier?.uiEpoch||0)<=epoch) p.verifier=null;
    if (!p.sample && !p.verifier) this.uiEarlyPush=null;
  }

  _attachOcrPush(child,run) {
    const stream=child.stdout;
    if (!stream) return;
    let sequence=0, hello=false, flush=null, down=false, fast=null, verify=null;
    const current=()=>!down && this.started && this.bridge===child && this.uiRun===run;
    const reader=frameReader(message=>{
      if (!current() || message.run!==run || message.seq<=sequence) return;
      if (message.type==='hello') {
        if (hello || message.seq!==1) return;
        hello=true;
        sequence=1;
        this._setFastPoll(true);
        return;
      }
      if (!hello) return;
      sequence=message.seq;
      this._setFastPoll(true);
      const p=message.sample;
      if (p.stage==='verify') {
        if (!verify || verify.generation<p.generation) verify=p;
      } else if (!fast || (fast.stage===p.stage && fast.generation<p.generation) ||
                 (p.stage==='fast' && fast.stage!=='fast')) fast=p;
      if (!flush) flush=setImmediate(()=>{
        flush=null;
        const x=fast,y=verify;
        fast=verify=null;
        // Multiple complete lines available to this event-loop turn get the
        // same coalescing rule as the file pair. No I/O between packet and UI.
        if (current()) this._acceptOcrPush(x,y,nowMs());
      });
    },()=>{
      if (current()) this._setFastPoll(false);
    });
    const data=bytes=>reader.write(bytes);
    const dead=()=>{
      if (!current()) return;
      reader.close();
      this._setFastPoll(false);
    };
    stream.on('data',data);
    stream.on('error',dead);
    stream.on('end',dead);
    stream.on('close',dead);
    this.uiPushDetach=()=>{
      down=true;
      reader.close();
      if (flush) clearImmediate(flush);
      flush=null;
      fast=verify=null;
      stream.removeListener('data',data);
      stream.removeListener('end',dead);
      stream.removeListener('close',dead);
      // Keep the installed error handler until the child stream is closed, so
      // a queued terminal pipe error during app shutdown is harmless.
    };
  }

  _spawnBridge() {
    if (!this.started || this.bridge) return;
    this._killBridge();
    this._setFastPoll(false);
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true });
      fs.rmSync(this.stateFile, { force: true });
      fs.rmSync(this.uiStateFile, { force: true });
      fs.rmSync(this.uiFastFile, { force: true });
      fs.rmSync(this.uiVerifyFile, { force: true });
    } catch { /* ignore */ }
    this.lastBridgeHash = '';
    this.lastBridgeSequence = 0;
    this.lastUiHash = '';
    this.lastUiVerifyHash = '';
    this.uiRun = crypto.randomUUID();
    this.restartCandidate=null;
    this.uiFastStat.clear();
    this.uiFastSeen = 0;
    this.uiSlowSeen = 0;
    this.uiSurface = 0;
    this.uiGeneration = 0;
    this.uiPendingFast = null;
    this.uiLastFast = null;
    this.uiVerifier = null;
    const usePush=!this.uiPushUnavailable;
    const args = [
      '-u',
      this.bridgePath,
      '--interval',
      '0.25',
      '--state-file',
      this.stateFile,
      '--ui-state-file',
      this.uiStateFile,
      '--ui-fast-file',
      this.uiFastFile,
      '--ui-verify-file',
      this.uiVerifyFile,
      '--ui-run',
      this.uiRun,
      '--ui-interval',
      '0.8',
      ...(usePush?['--ui-push']:[]),
    ];
    this.log(`[player] bridge spawn: ${this.pythonPath} ${args.join(' ')}`);
    let child;
    let errFd = 'ignore';
    try {
      errFd = fs.openSync(this.bridgeLogFile, 'a');
    } catch { /* ignore */ }
    try {
      child = spawn(this.pythonPath, args, {
        cwd: path.dirname(this.bridgePath),
        windowsHide: true,
        // Media and normal OCR stay file-based. Only small timing evidence
        // travels over this optional child stream; some hosts forbid pipes.
        stdio: ['ignore', usePush?'pipe':'ignore', errFd],
        env: {
          ...process.env,
          PYTHONIOENCODING: 'utf-8',
          PYTHONUTF8: '1',
          PYTHONUNBUFFERED: '1',
        },
      });
    } catch (err) {
      if (usePush && PIPE_UNAVAILABLE.has(err?.code)) this.uiPushUnavailable=true;
      this._handleBridgeFailure(err);
      return;
    } finally {
      if (typeof errFd === 'number') {
        try { fs.closeSync(errFd); } catch { /* ignore */ }
      }
    }
    this.bridge = child;
    this.bridgeReady = false;
    this.bridgeError = '';
    if (usePush) this._attachOcrPush(child,this.uiRun);

    child.on('error', (err) => {
      if (this.bridge!==child) return;
      this._detachOcrPush();
      this.bridge=null; // failed spawn may never emit 'exit'
      this._setFastPoll(false);
      if (usePush && PIPE_UNAVAILABLE.has(err?.code)) this.uiPushUnavailable=true;
      this.log('[player] bridge spawn failed:', err.message);
      this._handleBridgeFailure(err);
    });
    child.on('exit', (code, signal) => {
      if (this.bridge === child) {
        this._detachOcrPush();
        this.bridge = null;
        this._setFastPoll(false);
        this.bridgeReady = false;
        this.bridgeError = '酷狗播放信息连接已中断';
        this._emitPlayer();
        this._scheduleBridgeRestart();
      }
      this.log(`[player] bridge exit code=${code} signal=${signal}`);
    });
  }

  _pollBridgeState() {
    if (!this.stateFile) return;
    let raw;
    try {
      raw = fs.readFileSync(this.stateFile, 'utf8');
    } catch {
      return;
    }
    if (!raw) return;
    const hash = crypto.createHash('md5').update(raw).digest('hex');
    if (hash === this.lastBridgeHash) return;
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return; // atomic writes should make this nearly impossible
    }
    this.lastBridgeHash = hash;
    if (msg.type === 'state') {
      this._onBridgeState(msg);
    } else if (msg.type === 'error') {
      this.log('[player] bridge error:', msg.error);
      this.bridgeError = msg.error || '无法读取酷狗播放状态';
      this.bridgeReady = false;
      this._emitPlayer();
    }
  }

  _hasCurrentSmtc(now = nowMs()) {
    return this.timelineReliable && this.smtcReceivedAt > 0 &&
      this.smtcEvidenceAt > this.ocrSeekAt && now - this.smtcEvidenceAt <= SMTC_ACTIVE_EVIDENCE_MS;
  }

  _readOcrLane(file, fingerprint) {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch { return null; }
    if (!raw) return null;
    const hash = crypto.createHash('md5').update(raw).digest('hex');
    if (hash === this[fingerprint]) return null;
    try {
      const packet = JSON.parse(raw);
      this[fingerprint] = hash;
      return packet;
    } catch { return null; }
  }

  _uiEvidenceContext(now = nowMs()) {
    return {
      now, uiRun:this.uiRun, uiEpoch:this.smct?.uiEpoch, trackRevision:this.trackRevision,
      durationMs:this.actualDurationMs, status:this.rawStatus, rate:this.clock.rate,
      playbackChangedAt:this.playbackChangedAt, receivedAt:this.track?.receivedAt || now,
      settleUntil:this.uiSettleUntil, smtcEvidenceAt:this.smtcEvidenceAt,
      smtcCurrent:this._hasCurrentSmtc(now), hardObservedAt:this.uiHardObservedAt,
      // The screenshot may precede delivery of the previous anchor. Compare
      // with the projected clock at capture, not at poll time.
      positionAt:at=>this.clock.projectAt(at,true),
    };
  }

  _uiTransactionKey() {
    // A newer honest playback change always wins over a pending OCR reply.
    return [this.trackRevision, this.smct?.sourceAppId, this.smct?.uiEpoch,
      this.playbackChangedAt, this.rawStatus, this.clock.rate, this.smtcTimelineAt,
      this.smtcEvidenceAt, this.uiHardRevision, this.positionRevision].join('|');
  }

  _commitVerifiedUi(sample) {
    this.uiSync.discardPending(sample.observedAt);
    this.uiSync.lastGoodAt = sample.observedAt;
    this.uiSync.trackAdopted = true;
    this.iniSync.clearPendingSeek();
    this.ocrSeekAt = Math.max(this.ocrSeekAt, sample.observedAt);
  }

  _startFastUi(sample, verifier, now) {
    if (!this.bridgeReady) return false;
    const context = this._uiEvidenceContext(now);
    const provisional = fastTarget(sample, context);
    if (provisional === null) return false;
    const sameTick = verifyTarget(sample,verifier,context);
    if (sameTick) {
      // If the main loop already has the trustworthy answer, one update is
      // better than briefly showing a known-wrong line. This is not a fast
      // display win, even if recognition completed early in the bridge.
      this._commitVerifiedUi(verifier);
      if (sameTick.correct && sameTick.matchesLocal) return 'verified-silent';
      this._syncPosition(sameTick.correct ? sameTick.target : provisional,now,true);
    } else {
      this._syncPosition(provisional,now,true);
      this.uiPendingFast = {sample, key:this._uiTransactionKey(),
        until:sample.observedAt+VERIFY_MAX_AGE_MS};
    }
    this._emitPlayer();
    return sameTick ? 'verified' : 'provisional';
  }

  _finishFastUi(verifier, now) {
    const pending = this.uiPendingFast;
    if (!pending || !sameFrame(pending.sample,verifier)) return;
    this.uiPendingFast = null;
    if (!this.bridgeReady || pending.key!==this._uiTransactionKey() || now>=pending.until) return;
    const verdict = verifyTarget(pending.sample,verifier,this._uiEvidenceContext(now));
    if (!verdict) return; // Keep locally rolling; do not restore the old position.
    if (verdict.correct) this._syncPosition(verdict.target,now,true);
    this._commitVerifiedUi(verifier);
    if (verdict.correct) this._emitPlayer();
    return verdict.correct;
  }

  _allowsOcrNow(now=nowMs()) {
    const source=this.smct?.sourceAppId;
    return !!this.track && (!source || /kugou|kgmusic/i.test(String(source))) && now>=this.uiSettleUntil;
  }

  async _readFastOcrLane(file, current) {
    try {
      const stat=await fs.promises.stat(file,{bigint:true});
      if (!current() || !stat.isFile()) return null;
      const key=[stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs,stat.birthtimeNs].join(':');
      const previous=this.uiFastStat.get(file);
      if (key===previous?.key) return null;
      const raw=await fs.promises.readFile(file,'utf8');
      if (!current()) return null;
      this.uiFastStat.set(file,{key,raw});
      if (raw===previous?.raw) return null;
      return JSON.parse(raw);
    } catch {return null;}
  }

  async _pollFastUi() {
    if (this.uiFastInFlight || !this.started || !this.uiRun || !this._allowsOcrNow()) return;
    this.uiFastInFlight=true;
    const run=this.uiRun, revision=this.trackRevision;
    const current=()=>this.started && this.uiRun===run && this.trackRevision===revision && this._allowsOcrNow();
    try {
      const sample=await this._readFastOcrLane(this.uiFastFile,current);
      if (!current()) return;
      const verifier=sample?.stage==='fast' || this.uiPendingFast || this.uiLastFast
        ?await this._readFastOcrLane(this.uiVerifyFile,current):null;
      if (current()) this._receiveFastStages(sample,verifier,nowMs());
    } finally {this.uiFastInFlight=false;}
  }

  _allowOcrSurface(packet, advance=false) {
    // Optional for archived test captures. The current bridge publishes a
    // monotonically increasing number every time its visible target changes.
    if (packet.uiSurface===undefined) return !this.uiSurface;
    if (!Number.isSafeInteger(packet.uiSurface) || packet.uiSurface<1 ||
        packet.uiSurface<this.uiSurface) return false;
    if (packet.uiSurface>this.uiSurface) {
      if (!advance) return true; // may be the future half of a pair, not proof
      this.restartCandidate=null;
      if (this.uiSurface) {
        this.uiPendingFast=null;
        this.uiLastFast=null;
        if (this.uiVerifier?.uiSurface!==packet.uiSurface) this.uiVerifier=null;
        this.uiSync.discardPending();
      }
      this.uiSurface=packet.uiSurface;
    }
    return true;
  }

  _receiveFastStages(sample,verifier,now=nowMs()) {
    if (!this._allowsOcrNow(now)) return;
    if (this.uiPendingFast && (now>=this.uiPendingFast.until ||
        this.uiPendingFast.key!==this._uiTransactionKey() || !this.bridgeReady)) {
      this.uiPendingFast=null;
      this.uiLastFast=null;
    }
    if (this.uiLastFast && now-this.uiLastFast.observedAt>=VERIFY_MAX_AGE_MS) this.uiLastFast=null;
    if (verifier?.uiRun===this.uiRun && verifier.uiEpoch===this.smct?.uiEpoch && this._allowOcrSurface(verifier) &&
        (!this.uiVerifier || this.uiVerifier.generation<=verifier.generation)) this.uiVerifier=verifier;
    if (sample && sample.uiRun===this.uiRun && sample.uiEpoch===this.smct?.uiEpoch &&
        Number.isSafeInteger(sample.generation) && sample.generation>this.uiFastSeen && this._allowOcrSurface(sample,true)) {
      this.uiFastSeen=sample.generation;
      const context=this._uiEvidenceContext(now);
      if (this.bridgeReady &&
          !this._nearTrackRestart(sample.positionMs,sample.durationMs,sample.observedAt) &&
          fastTarget(sample,context)!==null) {
        this.uiVisiblePhase.reset();
        this.uiPendingFast=null;
        this.uiLastFast=sample;
        this.uiGeneration=sample.generation;
        const used=this._startFastUi(sample,this.uiVerifier,now);
        if (used==='verified' || used==='verified-silent') {
          this.uiVerifier=null;
          this.uiLastFast=null;
        }
      } else {
        // The seconds changed *as expected*. Keep the existing anchor and any
        // pending genuine correction. Do not paint 40 times per second.
        if (continuousClock(sample,context)) {
          this.uiSync.lastGoodAt=Math.max(this.uiSync.lastGoodAt,sample.observedAt);
          this.iniSync.clearPendingSeek();
        } else if (!this.uiPendingFast && sample.stage==='fast') this.uiLastFast=sample;
        if (this.bridgeReady && phaseFrameClock(sample,context)) {
          const nudge=this.uiVisiblePhase.observe(sample,{
            now,rate:this.clock.rate,playing:this.rawStatus==='playing',smtcCurrent:this._hasCurrentSmtc(now),
            clockPosition:this.clock.positionAt(now),key:this._uiTransactionKey()+'|'+this.uiSurface,
          });
          if (nudge) this.clock.slewPhase(nudge.deltaMs,now);
        } else if (sample.stage==='digits') this.uiVisiblePhase.reset();
      }
    }
    if (!this.uiVerifier) return;
    if (this.uiPendingFast && sameFrame(this.uiPendingFast.sample,this.uiVerifier)) {
      this._finishFastUi(this.uiVerifier,now);
      this.uiVerifier=null;
      this.uiLastFast=null;
    } else if (sameFrame(this.uiLastFast,this.uiVerifier)) {
      // A fast candidate declined by an authoritative SMTC clock still lets
      // independently dated generic OCR follow the conservative old rules.
      if (this.uiVerifier.ok && this.uiVerifier.verifiedClock===true && this.bridgeReady &&
          this.uiVerifier.generation>=this.uiGeneration) this._applyUiSample(this.uiVerifier);
      this.uiVerifier=null;
      this.uiLastFast=null;
    } else if (this.uiVerifier.generation<=this.uiFastSeen) this.uiVerifier=null;
  }

  _pollUiState() {
    if (!this._allowsOcrNow()) return;
    const sample=this._readOcrLane(this.uiStateFile,'lastUiHash');
    if (!sample) return;
    if (sample.stage) {
      if (sample.stage!=='normal' || sample.uiRun!==this.uiRun || sample.uiEpoch!==this.smct?.uiEpoch ||
          !Number.isSafeInteger(sample.generation) || sample.generation<=this.uiSlowSeen || !this._allowOcrSurface(sample,true)) return;
      this.uiSlowSeen=sample.generation;
      if (sample.generation<=this.uiGeneration || sample.captureStartAt<this.uiHardObservedAt) return;
    }
    if (!sample.ok) {
      const uiError=sample.error?String(sample.error):'';
      if (uiError && uiError!==this.uiLastError) {
        this.uiLastError=uiError;
        this.log('[player] ui clock unavailable:',uiError);
      }
      return;
    }
    this.uiLastError='';
    this._applyUiSample(sample);
  }

  _nearTrackRestart(position, duration, at) {
    const known=this.actualDurationMs;
    return this.rawStatus==='playing' && known>=RESTART_MIN_DURATION_MS &&
      Number.isFinite(duration) && Math.abs(duration-known)<=UI_DURATION_TOLERANCE_MS &&
      Number.isFinite(position) && position>=0 && position<=RESTART_HEAD_MS &&
      Number.isFinite(at) && this.clock.projectAt(at,true)>=known-RESTART_TAIL_MS;
  }

  _finishTrackRestart(seenAt, arrivedAt, source) {
    this.restartCandidate=null;
    this.restartFence={seenAt, arrivedAt, source, staleSmtcPos:this.lastSmtcPositionMs};
    this.uiPendingFast=null;
    this.uiLastFast=null;
    this.uiVerifier=null;
    this.uiVisiblePhase.reset();
    this.uiSync.discardPending(seenAt);
    this.uiSync.trackAdopted=true;
    this.uiHardObservedAt=Math.max(this.uiHardObservedAt,seenAt);
    this.uiHardRevision++;
    this.iniSync.clearPendingSeek();
  }

  _observeTrackRestart(sample, now) {
    const at=Number(sample.observedAt);
    const rate=this.clock.rate;
    const phase=ocrPhase(sample,at,now,rate);
    // Two separate pixels, framed after the last status/recording boundary.
    // Keep this narrow proof independent of noisy fresh SMTC tail reposts.
    if (!sample.ok || !phase || now-at>RESTART_CONFIRM_MAX_MS ||
        sample.captureStartAt<Math.max(this.track.receivedAt,this.uiSettleUntil,this.playbackChangedAt)) return;
    // A geometry/visible target change invalidates earlier pixel proof.
    // Omit-none legacy samples may pair only with legacy samples, and only
    // while the active transport is unchanged.
    if ((sample.uiRun!==undefined && sample.uiRun!==this.uiRun) ||
        (sample.uiEpoch!==undefined && sample.uiEpoch!==this.smct?.uiEpoch) ||
        (sample.uiSurface!==undefined && sample.uiSurface!==this.uiSurface)) return;
    const scope=JSON.stringify([this.uiRun,this.smct?.uiEpoch,this.uiSurface,
      sample.uiRun,sample.uiEpoch,sample.uiSurface,this.playbackChangedAt,this.positionRevision]);
    const old=this.restartCandidate?.scope===scope ? this.restartCandidate : null;
    if (old && (at<=old.at || sample.captureStartAt<=old.end)) return;
    const candidate={at,end:sample.captureEndAt,rate,phase,trackRevision:this.trackRevision,scope};
    const gap=old ? at-old.at : Infinity;
    const proof=old && old.trackRevision===candidate.trackRevision && old.rate===rate &&
      Math.abs(old.phase.durationMs-phase.durationMs)<=UI_DURATION_TOLERANCE_MS &&
      gap<=RESTART_CONFIRM_MAX_MS ? sharedOcrPhase([old.phase,phase]) : null;
    if (!proof) { this.restartCandidate=candidate; return; }
    if (gap<RESTART_CONFIRM_MIN_MS) return;
    const midpoint=(proof.low+proof.high)/2+now*rate;
    this._finishTrackRestart(at,now,'ocr');
    this.uiSync.lastGoodAt=at;
    this.ocrSeekAt=Math.max(this.ocrSeekAt,at);
    this.timelineReliable=false;
    this._syncPosition(Math.max(0,midpoint),now,true);
    this.restartFence.revision=this.positionRevision;
    this._emitPlayer();
  }

  _resetTrackRestart() {
    this.restartCandidate=null;
    this.restartFence=null;
    this.lastSmtcPositionMs=null;
  }

  _applyUiSample(sample) {
    if (!this.track || Number(sample.observedAt) < this.uiSettleUntil) return;
    const sourceSig = String(sample.captureMethod || sample.source || 'ocr');
    if (this.uiSourceLogged !== sourceSig) {
      this.uiSourceLogged = sourceSig;
      this.log(
        `[player] ui clock source: ${sourceSig} position=${sample.positionMs}ms total=${sample.durationMs}ms`
      );
    }
    const now = nowMs();
    if (this.restartFence && (Number(sample.observedAt)<=this.restartFence.seenAt ||
        (Number.isFinite(sample.captureStartAt) && sample.captureStartAt<=this.restartFence.seenAt))) return;
    if (this._nearTrackRestart(sample.positionMs,sample.durationMs,Number(sample.observedAt)) &&
        ocrPhase(sample,Number(sample.observedAt),now,this.clock.rate)) {
      this._observeTrackRestart(sample,now);
      return;
    }
    // No compatible new head after a trustworthy tail/mid-track frame.
    if (sample.ok && this.restartCandidate && Number(sample.observedAt)>this.restartCandidate.at) this.restartCandidate=null;
    const smtcCurrent = this._hasCurrentSmtc(now);
    // Legacy samples carry no capture window, and are not strong enough to
    // contradict a current system reading. Modern OCR can run in parallel,
    // but a window with a clearly different duration may be another song or
    // player window. It is not evidence against the current system reading.
    if (smtcCurrent &&
        (!Number.isFinite(sample.durationMs) || sample.durationMs <= 0 ||
          Math.abs(sample.durationMs - this.actualDurationMs) > UI_DURATION_SMTC_TOLERANCE_MS ||
          Number(sample.captureStartAt) <= this.smtcEvidenceAt ||
          !ocrPhase(sample, Number(sample.observedAt), now, this.clock.rate))) return;
    const previousPosition = this.clock.positionAt(now);
    const previousClockDuration = this.clock.durationMs;
    const previousDuration = Math.max(
      Number(this.track.knownDurationMs) || 0,
      Number(this.clock.durationMs) || 0
    );
    const result = this.uiSync.observe(sample, {
      now,
      playing: this.rawStatus === 'playing',
      clockPosition: previousPosition,
      playbackRate: this.clock.rate,
      smtcCurrent,
      preservePreciseClock: this.smtcEverAligned && this.smtcEvidenceAt > this.ocrSeekAt,
      // A search result can be a preview or a different recording. Only
      // vouched-for duration can suppress the window's duration confirmation.
      knownDurationMs: this.clock.durationMs,
    });
    if (this.uiSync.lastGoodAt === Number(sample.observedAt)) this.iniSync.clearPendingSeek();
    if (!result) return;
    if (!smtcCurrent && Number.isFinite(result.durationMs)) {
      // The UI shows whole seconds. Keep one extra second so a fractional final
      // second never makes the local clock hit the old/wrong duration first.
      const targetDuration = Math.max(
        1000,
        Number(result.durationMs) + UI_DURATION_SAFETY_MS
      );
      this.track.knownDurationMs = targetDuration;
      this.clock.setDuration(targetDuration);
      this.actualDurationMs = Number(result.durationMs) || this.actualDurationMs;
      this.log(`[player] ui event duration ${previousDuration} -> ${targetDuration}ms`);
    }
    if (Number.isFinite(result.positionMs)) {
      if (result.seek) this.ocrSeekAt = Math.max(this.ocrSeekAt, Number(sample.observedAt) || 0);
      this._syncPosition(result.positionMs, now, result.seek);
      this.log(
        `[player] ui event position ${previousPosition} -> ${Math.round(result.positionMs)}ms`
      );
    }
    if (this.clock.positionAt(now)!==previousPosition || this.clock.durationMs!==previousClockDuration) {
      this.uiHardObservedAt=Math.max(this.uiHardObservedAt,Number(sample.observedAt)||0);
      this.uiHardRevision++;
    }
    this._maybeRecheckRecording();
  }

  _syncPosition(position, at = nowMs(), forceSeek = false) {
    const previous = this.clock.positionAt(at);
    this.clock.sync(position, at, this.rawStatus === 'playing');
    const difference = Math.abs(this.clock.positionAt(at) - previous);
    if (difference > POSITION_JUMP_MS || (forceSeek && difference > 0)) {
      this.positionRevision += 1;
    }
  }

  _applyPlaybackRate(rate, receivedAt) {
    if (!this.clock.setRate(rate, receivedAt)) return;
    this.restartCandidate=null;
    this.playbackChangedAt = receivedAt;
    this.uiSync.discardPending(receivedAt);
    this.iniSync.clearPendingSeek();
  }

  _applySmtcTimeline(msg, receivedAt) {
    // A session may provide a duration without providing a useful position.
    // Legacy bridge messages represented a reading at reception instead.
    const duration = Number(msg.durationMs) || 0;
    const stamped = Object.hasOwn(msg, 'timelineUpdatedAt');
    const timestamp = msg.timelineUpdatedAt;
    const playing = this.rawStatus === 'playing';
    if (
      !Number.isFinite(duration) || duration <= 0 ||
      !Number.isFinite(msg.positionMs) || msg.positionMs < 0 ||
      (stamped && (!Number.isFinite(timestamp) || timestamp <= 0 ||
        timestamp > receivedAt + 1000 ||
        (playing && (receivedAt - timestamp) * this.clock.rate > duration + 1000)))
    ) {
      this.timelineReliable = false;
      return;
    }
    // A later metadata/status poll may carry exactly the same timestamp. Its
    // position is from then, not now; keep the running clock, not the stale value.
    if (stamped && (timestamp <= this.smtcTimelineAt ||
        (!this.track.firstTrack && timestamp < this.track.receivedAt - 1000) ||
        (this.smtcEverAligned && timestamp < this.playbackChangedAt - 1000))) return;
    // A status packet can carry an unpublished pre-seek timeline even though
    // the file was delivered later. It must not move the lyrics back.
    if (stamped && timestamp <= this.ocrSeekAt) return;
    const fence=this.restartFence;
    if (fence && stamped && timestamp<=fence.seenAt) return;
    const echoesTail=old=>stamped && playing && Number.isFinite(old) &&
      duration>=RESTART_MIN_DURATION_MS && Math.abs(duration-this.actualDurationMs)<=UI_DURATION_TOLERANCE_MS &&
      msg.positionMs>=duration-RESTART_TAIL_MS && Math.abs(msg.positionMs-old)<=RESTART_ECHO_JITTER_MS;
    // Reposted tail anchors can change by a few milliseconds while the player
    // has already restarted. Do not let one reset corroboration, or briefly
    // put the last lyric back. Different precise seeks still win immediately.
    if (fence?.source==='ocr' && receivedAt-fence.arrivedAt<=RESTART_ECHO_MS &&
        echoesTail(fence.staleSmtcPos)) return;
    if (this.restartCandidate?.trackRevision===this.trackRevision &&
        receivedAt-this.restartCandidate.at<=RESTART_CONFIRM_MAX_MS &&
        this._nearTrackRestart(0,duration,receivedAt) && echoesTail(this.lastSmtcPositionMs)) return;
    const restarted=stamped && this._nearTrackRestart(msg.positionMs,duration,timestamp);
    if (restarted) {
      this._finishTrackRestart(Math.min(timestamp,receivedAt),receivedAt,'smtc');
    }
    this.lastSmtcPositionMs=msg.positionMs;

    this.timelineReliable = true;
    this.smtcReceivedAt = receivedAt;
    this.smtcEvidenceAt = stamped ? Math.min(timestamp, receivedAt) : receivedAt;
    this.smtcEverAligned = true;
    if (stamped) this.smtcTimelineAt = timestamp;
    this.iniSync.clearPendingSeek();
    // Do not let old window pixels override an exact anchor. If SMTC later
    // stops publishing, OCR can verify a seek but not "initially align" again.
    this.uiSync.discardPending(this.smtcEvidenceAt);
    this.uiSync.trackAdopted = true;
    this.track.knownDurationMs = duration;
    this.clock.setDuration(duration);
    this.actualDurationMs = duration;
    const elapsed = stamped && playing ? Math.max(0, receivedAt - timestamp) * this.clock.rate : 0;
    this._syncPosition(Math.min(duration, msg.positionMs + elapsed), receivedAt);
    if (restarted) this.restartFence.revision=this.positionRevision;
  }

  _recordingConflict(song) {
    if (!this.track || !song) return '';
    const track = lyricsApi.splitTitleArtist(this.track.title, this.track.artist);
    return lyricsApi.recordingConflict({ ...track, durationMs:this.actualDurationMs }, song);
  }

  _maybeRecheckRecording(song) {
    if (!this.track || this.recordingRetryDone || this.lyricsView.source === 'local') return false;
    const selected = song || (
      this.lyricsView.songKey === this.track.songKey && this.lyricsView.status === 'ready'
        ? this.currentLyrics?.matchedSong : this.currentSongInfo
    );
    const mismatch = this._recordingConflict(selected);
    if (!mismatch) return false;

    this.recordingRetryDone = true;
    const track = this.track;
    this.log('[player] candidate recording mismatch; re-matching', mismatch);
    this.cache.delete(track);
    this._loadLyricsAndArt(track, { force: true });
    return true;
  }

  _handleBridgeFailure(err) {
    this.retryingBridge = true;
    this.bridgeReady = false;
    this.bridgeError = `无法启动酷狗播放信息读取程序：${err.message}`;
    this.log('[player]', this.bridgeError);
    this._emitPlayer(true);
    this._scheduleBridgeRestart();
  }

  _scheduleBridgeRestart() {
    if (!this.started || this.bridgeRestartTimer) return;
    const delay = this.bridgeRestartDelay;
    this.bridgeRestartDelay = Math.min(15000, Math.round(this.bridgeRestartDelay * 1.7));
    this.bridgeRestartTimer = setTimeout(() => {
      this.bridgeRestartTimer = null;
      this._spawnBridge();
    }, delay);
  }

  _killBridge() {
    const child = this.bridge;
    this.bridge = null;
    this._detachOcrPush();
    if (!child) return;
    try {
      child.removeAllListeners();
      child.kill();
    } catch { /* ignore */ }
    this.bridgeReady = false;
  }

  _onBridgeState(msg) {
    if (Number.isSafeInteger(msg.bridgeSequence)) {
      if (msg.bridgeSequence <= this.lastBridgeSequence) return;
      this.lastBridgeSequence = msg.bridgeSequence;
    }
    const receivedAt = nowMs();
    if (this.bridgeRestartDelay > 1500) this.bridgeRestartDelay = 1500; // recovered
    this.bridgeReady = true;
    this.bridgeError = '';
    if (this.smct?.uiEpoch!==msg.uiEpoch) this.restartCandidate=null;
    this.smct = msg;
    this.rawNote = msg.note || '';

    const title = clean(msg.title);
    const artist = clean(msg.artist);
    const album = clean(msg.album);
    const status = String(msg.status || 'idle');

    if (status === 'idle') {
      this.missingTitleSince = 0;
      this._clearTrack();
      this.rawStatus = 'idle';
      this._emitPlayer();
      return;
    }

    if (!title) {
      // Windows sometimes exposes a KuGou session with empty metadata for a
      // poll or two while artwork/title are being populated. Do not throw away
      // the local clock for that; keep the current lyrics until metadata
      // returns (or give up after a short grace period).
      if (this.track) {
        if (!this.missingTitleSince) this.missingTitleSince = receivedAt;
        if (receivedAt - this.missingTitleSince <= 6000) {
          this._applyBridgeStatus(status, receivedAt);
          this._tryApplyIni();
          this._emitPlayer();
          return;
        }
      }
      this.missingTitleSince = 0;
      this._clearTrack();
      this.rawStatus = 'idle';
      this._emitPlayer();
      return;
    }
    this.missingTitleSince = 0;

    if (!this.track || !isLikelySameTrack(this.track, { title, artist, album })) {
      this._beginTrack({ title, artist, album }, msg, receivedAt);
      this._applyBridgeStatus(status, receivedAt);
    } else {
      // Metadata can be filled in slightly after the first title appears,
      // and the featured-artist string can be corrected shortly after that.
      // Both are the same song, so keep the existing local clock.
      const previousLocalKey = makeSongKey(this.track);
      if (artist && !this.track.artist) this.track.artist = artist;
      if (album && !this.track.album) this.track.album = album;
      const refinedLocalKey = makeSongKey(this.track);
      if (previousLocalKey !== refinedLocalKey && this.options.localLyrics?.refine) {
        try {
          if (this.options.localLyrics.refine(previousLocalKey, refinedLocalKey)) {
            this._loadLyricsAndArt(this.track);
          }
        } catch {
          this.log('[player] could not promote local lyric metadata; previous copy preserved');
        }
      }
      this._applyBridgeStatus(status, receivedAt);
      this._applyPlaybackRate(msg.playbackRate, receivedAt);
      this._applySmtcTimeline(msg, receivedAt);
      if (msg.coverBase64 || msg.coverHash) this._applyBridgeCover(msg, receivedAt);
    }

    this._tryApplyIni();
    this._drainEarlyOcrPush();
    this._emitPlayer();
    this._maybeRecheckRecording();
  }

  _beginTrack(meta, msg, receivedAt) {
    this._resetTrackRestart();
    this._abortFetch();
    this._stopRetryTimer();
    this.stoppedSince = 0;
    this.stoppedTimer = null;
    const firstTrack = !this.uiEverHadTrack;
    this.uiSettleUntil = firstTrack ? 0 : receivedAt + UI_TRACK_SETTLE_MS;
    this.uiEverHadTrack = true;
    this.uiSourceLogged = '';

    const track = {
      title: meta.title,
      artist: meta.artist,
      album: meta.album,
      songKey: makeSongKey(meta),
      knownDurationMs: 0,
      receivedAt,
      firstTrack,
    };
    this.uiPendingFast = null;
    this.uiLastFast = null;
    this.uiHardObservedAt = 0;
    this.uiHardRevision++;
    this.track = track;
    this.trackRevision += 1;
    this.rawStatus = msg.status || 'idle';
    this.timelineReliable = false;
    this.smtcReceivedAt = 0;
    this.smtcEvidenceAt = 0;
    this.ocrSeekAt = 0;
    this.smtcEverAligned = false;
    this.playbackChangedAt = receivedAt;
    this.currentSongInfo = null;
    this.actualDurationMs = 0;
    this.recordingRetryDone = false;
    this.missingTitleSince = 0;
    this.iniSync.reset();
    this.uiSync.reset(receivedAt);

    const playing = this.rawStatus === 'playing';
    this.clock.reset(0, receivedAt, playing);
    this._applyPlaybackRate(msg.playbackRate, receivedAt);
    this._applySmtcTimeline(msg, receivedAt);

    // Only the same delivered thumbnail may be reused as current artwork.
    // Main can show a previous sleeve as backdrop without making it this song's.
    if (msg.coverBase64 || (msg.coverHash && this.coverVersion === `smto:${msg.coverHash}`)) {
      this._applyBridgeCover(msg, receivedAt);
    } else {
      this._clearCover();
    }

    this.lyricsRetryCount = 0;
    this._emitLyrics({
      songKey: track.songKey,
      status: 'loading',
      lines: [],
      message: '正在寻找歌词',
      source: '',
      hasWordTiming: false,
    });
    this.log(`[player] track: ${meta.artist} - ${meta.title}`);

    // Let the first playback state render immediately, then fetch lyrics.
    const token = this.fetchToken;
    setImmediate(() => {
      if (!this.track || this.track.songKey !== track.songKey || this.fetchToken !== token) return;
      this._loadLyricsAndArt(track);
    });
  }

  _applyBridgeCover(msg, at) {
    const hash = String(msg.coverHash || '');
    if (!hash) {
      this._clearCover();
      return;
    }
    this.smctCoverHash = hash;
    // When SMTC repeats the same image on a new track, record the new owner
    // even though the actual bytes do not need reloading.
    if (this.coverVersion === `smto:${hash}` && this.coverBuffer?.length) {
      this.coverTrackKey = this.track ? this.track.songKey : '';
      return;
    }
    if (!msg.coverBase64) return;
    // A high-resolution cover for this same track already replaced the small
    // SMTC thumbnail; don't downgrade it after a bridge reconnect.
    if (this.highResCoverFor && this.highResCoverFor === this.track?.songKey) {
      try {
        const incoming = Buffer.from(msg.coverBase64, 'base64');
        if (incoming.length && incoming.length <= (this.coverBuffer ? this.coverBuffer.length : 0)) return;
      } catch { /* fall through to normal handling */ }
    }
    try {
      const buffer = Buffer.from(msg.coverBase64, 'base64');
      if (!buffer.length) return;
      this.coverBuffer = buffer;
      this.coverMime = msg.coverMime || 'image/jpeg';
      this.coverVersion = `smto:${hash}`;
      this.coverKey = this.coverVersion;
      this.coverTrackKey = this.track ? this.track.songKey : '';
      this._emitPlayer();
    } catch { /* ignore broken artwork */ }
  }

  _setCover(buffer, mime, coverUrl = '') {
    const hash = crypto.createHash('md5').update(buffer).digest('hex');
    this.coverBuffer = buffer;
    this.coverMime = mime || 'image/jpeg';
    this.coverVersion = `cover:${hash}`;
    this.coverKey = coverPositions.coverKeyFor(this.coverVersion, coverUrl);
    this.coverTrackKey = this.track ? this.track.songKey : '';
    if (this.track) this.highResCoverFor = this.track.songKey;
    this._emitPlayer();
  }

  _clearCover() {
    this.coverBuffer = null;
    this.coverMime = '';
    this.coverVersion = '';
    this.coverKey = '';
    this.coverTrackKey = '';
    this.highResCoverFor = '';
    this.smctCoverHash = '';
  }

  _applyBridgeStatus(status, at) {
    if (!this.track) return;
    const wasPlaying = this.clock.playing;
    if (status !== this.lastBridgeStatus) {
      this.log('[player] bridge status', `${this.lastBridgeStatus || '?'} -> ${status}`);
      this.lastBridgeStatus = status;
    }

    if (status === 'stopped' || status === 'closed') {
      this.rawStatus = status;
      if (!this.stoppedSince) this.stoppedSince = at;
      this.clock.setPlaying(false, at);
    } else if (status === 'playing') {
      this.rawStatus = 'playing';
      this.stoppedSince = 0;
      this.clock.setPlaying(true, at);
    } else if (status === 'paused') {
      this.rawStatus = 'paused';
      this.stoppedSince = 0;
      this.clock.setPlaying(false, at);
    } else {
      // 'opened' / 'changing': transient loading transitions. If the local
      // clock was already playing, keep it running; otherwise stay paused.
      if (!this.clock.playing) {
        this.rawStatus = status;
        this.clock.setPlaying(false, at);
      }
    }
    if (wasPlaying !== this.clock.playing) {
      this.restartCandidate=null;
      this.playbackChangedAt = at;
      this.uiSync.discardPending(at);
      this.iniSync.clearPendingSeek();
    }
  }

  _tick() {
    if (!this.started) return;
    const now = nowMs();
    this._pollBridgeState();
    this._pollUiState();
    if (this.track) {
      if (this.stoppedSince && now - this.stoppedSince > STOPPED_GRACE_MS && this.rawStatus !== 'playing') {
        this.log('[player] stopping stale track');
        this._clearTrack();
      }
    }
    if (this.track) this._emitPlayer();
  }

  _tryApplyIni() {
    const now = nowMs();
    if (!this.track || this._hasCurrentSmtc(now) || this.uiSync.isFresh(now)) return;
    const snap = this.iniReader.read();
    if (!snap || !Number.isFinite(snap.position) || snap.position < 0) return;
    if (!iniTitleMatchesSong(snap.title, this.track)) return;

    const observedAt = snap.mtimeMs;
    if (!Number.isFinite(observedAt) || observedAt > now + 1000) return;
    // Do not let a delayed file override a freshly aligned visible clock or
    // reuse a checkpoint captured before a newer sample, track or pause/resume.
    if (observedAt <= Math.max(this.uiSync.lastGoodAt, this.smtcTimelineAt,this.restartFence?.seenAt||0)) return;
    if (observedAt < this.track.receivedAt && !this.track.firstTrack) return;
    if (observedAt < this.playbackChangedAt && this.playbackChangedAt !== this.track.receivedAt) return;

    const localAt = this.clock.positionAt(observedAt);
    const playing = this.rawStatus === 'playing';
    const result = this.iniSync.observe(
      this.track.songKey,
      snap.position,
      localAt,
      playing,
      !this.uiSync.lastGoodAt && !this.smtcEverAligned
    );
    if (!result) return;

    if (result.sync) {
      this.uiHardObservedAt=Math.max(this.uiHardObservedAt,observedAt);
      this.uiHardRevision++;
      this._syncPosition(result.position + (playing ? Math.max(0, now - observedAt) * this.clock.rate : 0), now);
      this.log(
        '[player] checkpoint sync',
        result.adopted ? 'adopted-in-progress' : 'seek',
        `${result.position}ms`,
        `lead=${Math.round(result.leadMs)}ms`
      );
    } else if (result.first) {
      this.log('[player] checkpoint lead', `${Math.round(result.leadMs)}ms`);
    }
  }

  refreshLyricsForCurrent(expectedKey) {
    if (!expectedKey || this.track?.songKey !== expectedKey) return false;
    this._loadLyricsAndArt(this.track);
    return true;
  }

  _loadLyricsAndArt(track, options = {}) {
    this._abortFetch();
    const token = ++this.fetchToken;
    this.abortController = new AbortController();
    const signal = this.abortController.signal;
    if (this.options.localLyrics) {
      let local;
      try {
        local = this.options.localLyrics.load({
          ...track, songKey: makeSongKey(track), durationMs: this.actualDurationMs || this.clock.durationMs || 0,
        });
      } catch {
        // A copy damaged on disk must not break the standard fallback.
        this.log('[player] local lyric copy unavailable; using automatic matching');
      }
      if (local) {
        this.currentSongInfo = null;
        this._applyLyricsResult(track, local, null, token);
        return;
      }
    }
    const force = !!(options && options.force);
    if (force) this.currentSongInfo = null;
    const readCache = force ? null : this.cache.get(track);
    const cached = this._recordingConflict(readCache?.result?.matchedSong || readCache?.songInfo) ? null : readCache;
    if (cached) {
      this.log('[player] lyrics cache hit');
      this.currentSongInfo = cached.result.matchedSong || cached.songInfo || null;
      this._applyLyricsResult(track, cached.result, this.currentSongInfo, token);
      this._fetchHighResCover(track, cached.songInfo || this.currentSongInfo, token, signal);
      this._maybeRecheckRecording();
      return;
    }

    this._emitLyrics({
      songKey: track.songKey,
      status: 'loading',
      lines: [],
      message: '正在寻找歌词',
      source: '',
      hasWordTiming: false,
    });

    // Fetching a song match first gives us duration, artwork and a hash for a
    // much more accurate lyric lookup.
    (async () => {
      let songInfo = null;
      const searchDurationMs =
        this.actualDurationMs ||
        (this.track && this.track.songKey === track.songKey ? this.clock.durationMs : 0);
      try {
        const search = await lyricsApi.searchKugouSong({
          title: track.title,
          artist: track.artist,
          durationMs: searchDurationMs,
          actualDurationMs: this.actualDurationMs,
          album: track.album || '',
          signal,
        });
        songInfo = search.best || null;
      } catch (err) {
        if (err && err.code === 'ABORT_ERR') return;
        this.log('[player] song search failed:', err.message);
      }
      if (!this.track || this.track.songKey !== track.songKey || token !== this.fetchToken) return;
      this.currentSongInfo = songInfo;
      if (songInfo) {
        const tags = Array.isArray(songInfo.versionTags) && songInfo.versionTags.length
          ? ` tags=${songInfo.versionTags.join(',')}`
          : '';
        this.log(
          '[player] song match:',
          `${songInfo.artist} - ${songInfo.title}`,
          `album=${songInfo.album || '?'}`,
          `lookupAlbum=${track.album || '?'}`,
          `${songInfo.durationMs}ms${tags}`
        );
        if (!this.actualDurationMs && songInfo.durationMs) {
          track.knownDurationMs = Math.max(track.knownDurationMs || 0, songInfo.durationMs);
        }
        this._tryApplyIni();
        this._emitPlayer();
        this._fetchHighResCover(track, songInfo, token, signal);
      } else {
        this.log('[player] song match: none');
      }

      try {
        const downloaded = await lyricsApi.fetchLyrics({
          title: track.title,
          artist: track.artist,
          durationMs: this.actualDurationMs || searchDurationMs || songInfo?.durationMs || 0,
          actualDurationMs: this.actualDurationMs,
          album: track.album || '',
          songInfo,
          signal,
        });
        if (!this._isCurrent(track, token)) return;
        let result = lyricsApi.usableAutomaticLyrics(downloaded);
        const selected = result?.matchedSong || songInfo || null;
        // SMTC can fill duration/artist while an earlier request is in flight.
        // Do not briefly show or save that result if we can now rule it out.
        if (result && this._recordingConflict(selected)) {
          if (this._maybeRecheckRecording(selected)) return;
          result = null;
        }
        if (!result) {
          if (this._isCurrent(track, token)) {
            this.currentSongInfo = songInfo || null;
            this.cache.set(track, {
              title: track.title,
              artist: track.artist,
              songInfo: songInfo || null,
              result: null,
              noneAt: nowMs(),
            });
            this._emitLyrics({
              songKey: track.songKey,
              status: 'none',
              lines: [],
              message: '这首歌暂时没有同步歌词',
              source: '',
              hasWordTiming: false,
            });
            this._maybeRecheckRecording();
          }
          return;
        }
        this.cache.set(track, {
          title: track.title,
          artist: track.artist,
          songInfo: songInfo || selected,
          result,
        });
        this.currentSongInfo = selected;
        this.lyricsRetryCount = 0;
        this._applyLyricsResult(track, result, selected, token);
        this._maybeRecheckRecording();
      } catch (err) {
        if (err && err.code === 'ABORT_ERR') return;
        if (!this._isCurrent(track, token)) return;
        this.log('[player] lyrics fetch failed:', err.message);
        this._emitLyrics({
          songKey: track.songKey,
          status: 'error',
          lines: [],
          message: '歌词获取失败，稍后会自动重试',
          source: '',
          hasWordTiming: false,
        });
        this.lyricsRetryCount++;
        this._scheduleLyricsRetry(track, token);
      }
    })();
  }

  _isCurrent(track, token) {
    return !!(this.track && this.track.songKey === track.songKey && token === this.fetchToken);
  }

  _applyLyricsResult(track, result, songInfo, token) {
    if (!this._isCurrent(track, token)) return;
    // A lyric file's end or a guessed online duration is only a display
    // hint; it must never freeze the running clock before the song ends.
    if (!this.actualDurationMs) {
      track.knownDurationMs = Math.max(
        Number(result?.totalMs) || 0,
        Number(songInfo?.durationMs) || 0
      );
    }
    this.currentLyrics = result;
    this.log(`[player] lyrics ready: format=${result.format || '?'} lines=${result.lines ? result.lines.length : 0} wordTiming=${!!result.hasWordTiming}`);
    this._emitLyrics({
      songKey: track.songKey,
      status: 'ready',
      lines: result.lines || [],
      source: result.source || 'kugou',
      format: result.format || '',
      hasWordTiming: !!result.hasWordTiming,
      message: '',
    });
    this._emitPlayer();
  }

  _scheduleLyricsRetry(track, token) {
    this._stopRetryTimer();
    const delay = LYRICS_RETRY_MS + Math.min(20000, this.lyricsRetryCount * 5000);
    this.lyricsRetryTimer = setTimeout(() => {
      this.lyricsRetryTimer = null;
      if (!this._isCurrent(track, token)) return;
      this.cache.delete(track);
      this._loadLyricsAndArt(track);
    }, delay);
  }

  _stopRetryTimer() {
    if (this.lyricsRetryTimer) clearTimeout(this.lyricsRetryTimer);
    this.lyricsRetryTimer = null;
  }

  _abortFetch() {
    if (this.abortController) {
      try { this.abortController.abort(); } catch { /* ignore */ }
    }
    this.abortController = null;
    this.fetchToken++;
    this._stopRetryTimer();
  }

  async _fetchHighResCover(track, songInfo, token, signal) {
    const url = songInfo && songInfo.coverUrl;
    if (!url) return;
    // Keep the current media-session thumbnail when the selected search
    // result points at a different album. This avoids replacing the correct
    // KuGou artwork with a wrong-version cover; a missing album on either side
    // is not considered a conflict.
    if (
      this.coverVersion.startsWith('smto:') &&
      !lyricsApi.albumsCompatible(track.album || '', songInfo.album || '')
    ) {
      this.log(
        '[player] high-res cover skipped: album mismatch',
        `lookup=${track.album || '?'}`,
        `match=${songInfo.album || '?'}`
      );
      return;
    }
    const myToken = String(this.coverFetchToken + 1);
    this.coverFetchToken++;
    if (!this._isCurrent(track, token)) return;
    try {
      const res = await lyricsApi.kugouRequest(url, { signal, binary: true, timeoutMs: 10000 });
      if (res.statusCode !== 200 || !res.buffer || !res.buffer.length) return;
      if (res.buffer.length > 10 * 1024 * 1024) return;
      const mime = res.headers['content-type'] && res.headers['content-type'].startsWith('image/')
        ? res.headers['content-type'].split(';')[0]
        : 'image/jpeg';
      if (!this._isCurrent(track, token) || myToken !== String(this.coverFetchToken)) return;
      // Don't overwrite a newer SMTC cover for another song with this result.
      this._setCover(res.buffer, mime, url);
    } catch (err) {
      if (err && err.code === 'ABORT_ERR') return;
      this.log('[player] cover fetch failed:', err.message);
    }
  }

  _clearTrack() {
    this._resetTrackRestart();
    this._abortFetch();
    this._stopRetryTimer();
    if (this.track) this.trackRevision += 1;
    this.track = null;
    this.uiPendingFast = null;
    this.uiLastFast = null;
    this.uiHardObservedAt = 0;
    this.uiHardRevision++;
    this.timelineReliable = false;
    this.smtcReceivedAt = 0;
    this.smtcEvidenceAt = 0;
    this.ocrSeekAt = 0;
    this.smtcEverAligned = false;
    this.playbackChangedAt = 0;
    this.rawStatus = 'idle';
    this.rawNote = '';
    this.smct = null;
    this.stoppedSince = 0;
    this.missingTitleSince = 0;
    this.clock.reset(0, nowMs(), false);
    this.currentLyrics = null;
    this.currentSongInfo = null;
    this.actualDurationMs = 0;
    this.recordingRetryDone = false;
    this.iniSync.reset();
    this.uiSync.reset(nowMs());
    this._clearCover();
    this._emitLyrics({
      songKey: '',
      status: 'idle',
      lines: [],
      message: '',
      source: '',
      hasWordTiming: false,
    });
  }
}

module.exports = {
  PlayerService,
  PlaybackClock,
  IniCheckpointSync,
  UiTimeSync,
  UiVisiblePhase,
  KugouIniReader,
  LyricsDiskCache,
  makeSongKey,
  isLikelySameTrack,
  iniTitleMatchesSong,
  normalizeKeyPart,
  splitTitleArtistForDisplay,
  clean,
};
