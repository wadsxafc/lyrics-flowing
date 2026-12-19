'use strict';

const FIRST_MAX_AGE_MS = 1250;
const VERIFY_MAX_AGE_MS = 1850;
const BUCKET_MS = 1000;
const DIFFERENCE_MS = 2000;
const MAX_CAPTURE_SPAN = 600;
const STAMP_PAD = 24;
const FAST_MARGIN_MS = 320;

// The pixels show the whole seconds, not the exact fractional position. Keep
// their one-second range and extrapolate only while the same track is playing.
function bucket(sample, at, playing, rate) {
  const progress = playing ? Math.max(0, at - sample.observedAt) * rate : 0;
  const low = sample.positionMs + progress;
  return {low, high:low+BUCKET_MS, middle:Math.min(sample.durationMs+BUCKET_MS, low+BUCKET_MS/2)};
}

function sameFrame(a, b) {
  return a && b && a.uiRun===b.uiRun && a.uiEpoch===b.uiEpoch && a.generation===b.generation &&
    a.uiSurface===b.uiSurface && a.captureStartAt===b.captureStartAt && a.captureEndAt===b.captureEndAt && a.observedAt===b.observedAt;
}

function currentClock(sample, state, maxAge) {
  if (!sample || sample.ok !== true || !state.uiRun || !Number.isSafeInteger(state.uiEpoch) ||
      sample.uiRun!==state.uiRun || sample.uiEpoch!==state.uiEpoch ||
      !Number.isSafeInteger(sample.generation) || sample.generation<=0 ||
      !(state.durationMs>0) || state.smtcCurrent || !state.trackRevision ||
      !['playing','paused'].includes(state.status)) return false;
  if (!Number.isSafeInteger(sample.positionMs) || sample.positionMs<0 || sample.positionMs%BUCKET_MS ||
      !Number.isSafeInteger(sample.durationMs) || sample.durationMs<=0 || sample.durationMs%BUCKET_MS ||
      sample.positionMs>sample.durationMs || Math.abs(sample.durationMs-state.durationMs)>BUCKET_MS) return false;
  const {captureStartAt:start,captureEndAt:end,observedAt:at} = sample;
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && Number.isSafeInteger(at) &&
    start>=Math.max(state.playbackChangedAt,state.receivedAt,state.settleUntil,state.smtcEvidenceAt,state.hardObservedAt || 0) &&
    end-start<=MAX_CAPTURE_SPAN && start<=at && at<=end && end<=state.now+STAMP_PAD &&
    state.now-at<=maxAge;
}

function fastTarget(sample, state) {
  if (sample?.stage!=='fast' || sample.recognizer!=='digits-roi' ||
      !currentClock(sample,state,FIRST_MAX_AGE_MS)) return null;
  const captured=bucket(sample,sample.observedAt,false,1);
  const local=state.positionAt(sample.observedAt);
  const gap=Math.max(captured.low-local,local-captured.high);
  if (gap<FAST_MARGIN_MS) return null;
  return bucket(sample,state.now,state.status==='playing',state.rate).middle;
}

function continuousClock(sample, state) {
  if (!['normal','fast','digits'].includes(sample?.stage) || sample.recognizer!=='digits-roi' ||
      !currentClock(sample,state,FIRST_MAX_AGE_MS)) return false;
  const range=bucket(sample,sample.observedAt,false,1);
  const local=state.positionAt(sample.observedAt);
  return local>=range.low-FAST_MARGIN_MS && local<range.high+FAST_MARGIN_MS;
}

function phaseFrameClock(sample,state) {
  return sample?.stage==='digits' && sample.recognizer==='digits-roi' &&
    currentClock(sample,state,450);
}

function verifyTarget(initial, check, state) {
  if (check?.stage!=='verify' || check.verifiedClock!==true ||
      !['windows-roi','windows-full'].includes(check.recognizer) ||
      !sameFrame(initial,check) || check.durationMs!==initial.durationMs ||
      !currentClock(check,state,VERIFY_MAX_AGE_MS)) return null;
  const a=bucket(initial,state.now,state.status==='playing',state.rate);
  const b=bucket(check,state.now,state.status==='playing',state.rate);
  // Nearby displayed seconds are not a reason to visibly jump backwards or
  // forwards a second. A difference of two whole seconds leaves a full second
  // gap between the plausible ranges, even with rounding.
  const disagreement=Math.max(b.low-a.high,a.low-b.high)>=DIFFERENCE_MS-BUCKET_MS;
  const local=state.positionAt(state.now);
  return {target:b.middle,correct:disagreement,
    matchesLocal:local>=b.low-FAST_MARGIN_MS && local<b.high+FAST_MARGIN_MS};
}

module.exports={fastTarget,continuousClock,phaseFrameClock,verifyTarget,sameFrame,VERIFY_MAX_AGE_MS};
