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

  function playbackPositionWithinTrack(player, position) {
    const duration = Number(player?.durationMs) || 0;
    return player?.durationKnown !== false && duration > 0 ? Math.min(duration, position) : position;
  }

  function snapshotPosition(player, wallNow = Date.now()) {
    const pos = Math.max(0, Number(player.positionMs) || 0);
    // Main and window share the same wall clock. Only project while playing
    // and only for a credible time in transit; pauses never catch up.
    const age = wallNow - player.positionSampledAt;
    const elapsed = player.status === 'playing' && Number.isFinite(age) && age >= 0 && age <= 5000
      ? age * playbackRate(player.playbackRate) : 0;
    return playbackPositionWithinTrack(player, pos + elapsed);
  }

  const helpers = { groupSpans, activeIndex, snapshotPosition, playbackRate, playbackPositionWithinTrack };
  if (typeof module === 'object' && module.exports) module.exports = helpers;
  else root.lyricLayoutTools = helpers;
})(globalThis);
