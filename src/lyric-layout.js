'use strict';

// Shared by the renderer and dependency-free regression tests. Input indices
// address Unicode code points in the source timeline, not UTF-16 offsets.
(function (root) {
  function groupSpans(spans, cap) {
    const limit = Math.max(1, Math.trunc(cap) || 1);
    if (spans.length <= limit) return spans;
    // Choose the nearest legal word boundary to each group's share of the
    // remaining text. Count weights once: O(spans.length), even for narration.
    const prefix = [0];
    for (const span of spans) prefix.push(prefix.at(-1) + span.end - span.start);
    const groups = [];
    let at = 0;
    for (let left = limit; left > 0; left--) {
      const target = prefix[at] + (prefix.at(-1) - prefix[at]) / left;
      const lastEnd = spans.length - (left - 1); // reserve one span per later group
      let end = at + 1;
      while (end < lastEnd &&
        Math.abs(prefix[end + 1] - target) <= Math.abs(prefix[end] - target)) end++;
      groups.push({ start: spans[at].start, end: spans[end - 1].end });
      at = end;
    }
    return groups;
  }

  function activeIndex(lines, position) {
    // Upper bound: at equal timestamps the last entry wins, as before.
    let lo = 0, hi = lines.length;
    while (lo < hi) {
      const mid = lo + Math.floor((hi - lo) / 2);
      if (lines[mid].start <= position) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  }

  function playbackRate(value) {
    return Number.isFinite(value) && value >= 0.25 && value <= 4 ? value : 1;
  }

  const FOLLOWING_ENTRANCE_MAX_MS = 180;

  // Only for line 2 onward. Work in wall milliseconds so the transition gets
  // shorter at faster playback rates, never longer than a third of the line
  // nor half its shortest timed sung word. No timing source is modified.
  function followingEntranceMs(line, nextStart, position, rate) {
    const speed = playbackRate(rate);
    const start = Number(line.start) || 0;
    let end = Number.isFinite(line.end) && line.end > start ? line.end : Infinity;
    if (Number.isFinite(nextStart) && nextStart >= start) end = Math.min(end, nextStart);
    let budget = Math.min(FOLLOWING_ENTRANCE_MAX_MS, Math.max(0, end - Math.max(start, position)) / (3 * speed));
    for (const word of line.words || []) {
      if (Number.isFinite(word.start) && Number.isFinite(word.end) &&
          word.end > word.start && word.end > position && String(word.text || '').trim()) {
        budget = Math.min(budget, (word.end - word.start) / (2 * speed));
      }
    }
    return Math.max(0, budget);
  }

  function playbackPositionWithinTrack(player, position) {
    const duration = Number(player?.durationMs) || 0;
    return player?.durationKnown !== false && duration > 0 ? Math.min(duration, position) : position;
  }

  function phaseRateFor(player, base=playbackRate(player?.playbackRate)) {
    const hinted=player?.phaseRate;
    return player?.phaseAdjusting && Number.isFinite(hinted)
      ? Math.max(base*.8,Math.min(base*1.2,hinted)) : base;
  }

  function runningPresentation(predicted,position,base,phaseRate,blend) {
    const error=position-predicted;
    const adjust=Math.abs(error)>10 ? error*.55 : 0;
    if (!blend) return {position:predicted+adjust,rate:base};
    // A picture can slow down to catch a negative phase change; it should
    // never run the already visible karaoke highlight backwards to do so.
    const shown=predicted+Math.max(0,adjust);
    const rate=Math.max(base*.70,Math.min(base*1.25,phaseRate+(position-shown)/780));
    return {position:shown,rate};
  }

  function snapshotPosition(player, wallNow = Date.now()) {
    const pos = Math.max(0, Number(player.positionMs) || 0);
    // Main and window share the same wall clock. Only project while playing
    // and only for a credible time in transit; pauses never catch up.
    const age = wallNow - player.positionSampledAt;
    const elapsed = player.status === 'playing' && Number.isFinite(age) && age >= 0 && age <= 5000
      ? age * phaseRateFor(player) : 0;
    return playbackPositionWithinTrack(player, pos + elapsed);
  }

  const helpers = { groupSpans, FOLLOWING_ENTRANCE_MAX_MS, followingEntranceMs, activeIndex, snapshotPosition, playbackRate, playbackPositionWithinTrack, phaseRateFor, runningPresentation };
  if (typeof module === 'object' && module.exports) module.exports = helpers;
  else root.lyricLayoutTools = helpers;
})(globalThis);
