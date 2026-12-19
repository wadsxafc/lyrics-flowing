'use strict';

/**
 * Persistent per-album-artwork pan positions.
 *
 * The overlay displays several representations of the same album cover
 * (KuGou's SMTC thumbnail, a 1080px cover, the last-cover fallback, ...).
 * A cover key is deliberately based on the matched artwork URL when one is
 * available, so two songs from the same album share one position. If no URL
 * is available, the existing cover version (an image hash) is used instead.
 */

const crypto = require('node:crypto');

const MAX_COVER_POSITIONS = 500;
const COVER_KEY_RE = /^[a-z0-9][a-z0-9_-]*:[a-z0-9._:-]{1,190}$/i;

function clampPercent(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.round(Math.min(100, Math.max(0, n)) * 1000) / 1000;
}

function normalizeCoverUrl(url) {
  return String(url || '')
    .trim()
    .replace(/^http:/i, 'https:')
    .replace(/[?#].*$/, '');
}

function coverKeyFor(version, coverUrl = '') {
  const url = normalizeCoverUrl(coverUrl);
  if (url) {
    const digest = crypto.createHash('md5').update(url).digest('hex');
    return `art:${digest}`;
  }
  return String(version || '').trim();
}

function normalizeCoverKey(key) {
  const value = String(key || '').trim();
  return COVER_KEY_RE.test(value) ? value : '';
}

function normalizeCoverPosition(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const x = clampPercent(value.x);
  const y = clampPercent(value.y);
  if (x === null || y === null) return null;
  return { x, y };
}

function normalizeCoverPositions(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  let count = 0;
  for (const [rawKey, rawPosition] of Object.entries(raw)) {
    const key = normalizeCoverKey(rawKey);
    if (!key) continue;
    const position = normalizeCoverPosition(rawPosition);
    if (!position) continue;
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      delete out[key];
      count -= 1;
    }
    out[key] = position;
    count += 1;
    while (count > MAX_COVER_POSITIONS) {
      const oldest = Object.keys(out)[0];
      if (!oldest) break;
      delete out[oldest];
      count -= 1;
    }
  }
  return out;
}

function rememberCoverPosition(positions, key, x, y) {
  if (!positions || typeof positions !== 'object' || Array.isArray(positions)) return null;
  const normalizedKey = normalizeCoverKey(key);
  const position = normalizeCoverPosition({ x, y });
  if (!normalizedKey || !position) return null;
  // Re-insert so the most recently used position survives pruning.
  delete positions[normalizedKey];
  positions[normalizedKey] = position;
  while (Object.keys(positions).length > MAX_COVER_POSITIONS) {
    const oldest = Object.keys(positions)[0];
    if (!oldest) break;
    delete positions[oldest];
  }
  return position;
}

function getCoverPosition(positions, key) {
  const normalizedKey = normalizeCoverKey(key);
  if (!normalizedKey || !positions || typeof positions !== 'object') return null;
  if (!Object.prototype.hasOwnProperty.call(positions, normalizedKey)) return null;
  return normalizeCoverPosition(positions[normalizedKey]);
}

module.exports = {
  MAX_COVER_POSITIONS,
  clampPercent,
  normalizeCoverUrl,
  coverKeyFor,
  normalizeCoverKey,
  normalizeCoverPosition,
  normalizeCoverPositions,
  rememberCoverPosition,
  getCoverPosition,
};
