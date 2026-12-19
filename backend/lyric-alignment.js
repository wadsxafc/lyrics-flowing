'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const STEP_MS = 100;
const LIMIT_MS = 2000;

class SongAlignmentStore {
  constructor(directory) {
    this.directory = directory;
    this.memory = new Map();
  }

  _path(key) {
    return path.join(this.directory, createHash('sha256').update(key).digest('hex') + '.offset');
  }

  _read(key) {
    if (!key || typeof key !== 'string') return null;
    if (this.memory.has(key)) return this.memory.get(key);
    let value = null;
    try {
      const source = this._path(key);
      const stat = fs.statSync(source);
      if (stat.isFile() && stat.size <= 16) {
        const raw = fs.readFileSync(source, 'utf8').trim();
        if (/^-?\d{1,4}$/.test(raw)) {
          const parsed = Number(raw);
          if (Math.abs(parsed) <= LIMIT_MS && parsed % STEP_MS === 0) value = parsed;
        }
      }
    } catch { /* an absent or unreadable preference is the default 0 */ }
    this.memory.set(key, value);
    return value;
  }

  get(key) { return this._read(key) ?? 0; }

  set(key, advanceMs) {
    if (!key || typeof key !== 'string' || !Number.isFinite(advanceMs)) return false;
    const value = Math.max(-LIMIT_MS, Math.min(LIMIT_MS, Math.round(advanceMs / STEP_MS) * STEP_MS));
    if (this._read(key) === value) return true;
    fs.mkdirSync(this.directory, { recursive:true, mode:0o700 });
    const destination = this._path(key);
    const temp = destination + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temp, String(value) + '\n', { flag:'wx', mode:0o600 });
      fs.renameSync(temp, destination);
      this.memory.set(key, value);
    } finally {
      fs.rmSync(temp, {force:true});
    }
    return true;
  }

  refine(previousKey, nextKey) {
    if (!previousKey || !nextKey || previousKey === nextKey) return false;
    const previous = this._read(previousKey);
    // The more complete song identity wins, including an explicit zero.
    if (previous === null) return false;
    const migrated = this._read(nextKey) === null && this.set(nextKey, previous);
    // An incomplete title isn't a permanent alias for every recording with
    // that title. Otherwise its old value reappears when a later play starts
    // before the artist or album has loaded.
    fs.rmSync(this._path(previousKey), {force:true});
    this.memory.set(previousKey, null);
    return migrated;
  }
}

function alignmentLabel(advanceMs) {
  if (!advanceMs) return '当前：不偏移';
  const seconds = (Math.abs(advanceMs) / 1000).toFixed(1);
  return '当前：' + (advanceMs > 0 ? '提前 ' : '延后 ') + seconds + ' 秒';
}

// Only explicit enums enter clipboard text; don't serialize a player object.
function formatLyricDiagnostic(info = {}) {
  const source = {
    automatic:'自动匹配歌词',
    local:'用户选择的本地 LRC',
    none:'当前没有可用歌词',
    demo:'离线演示',
  };
  const cache = {
    unused:'未用自动歌词缓存',
    miss:'重新匹配',
    hit:'使用缓存',
    'notice-skipped':'已跳过缓存中的纯音乐占位',
    'legacy-skipped':'已跳过旧缓存，重新匹配',
  };
  const clock = {
    smtc:'Windows 系统进度',
    ocr:'酷狗窗口整秒读数',
    estimate:'本机估算',
  };
  const label = (entries, key, fallback) => Object.hasOwn(entries, key) ? entries[key] : fallback;
  let sourceLabel = label(source, info.source, '未知');
  if (info.source === 'automatic') {
    if (info.lookupMode === 'hash') sourceLabel += '（使用搜索到的候选标识）';
    if (info.lookupMode === 'metadata') sourceLabel += '（按歌名和歌手）';
  }
  return [
    '浮词对齐诊断',
    '歌词来源：' + sourceLabel,
    '歌词缓存：' + label(cache, info.cache, '未知'),
    '纯音乐占位：' + (info.noticeRejected === true ? '已拒绝' : '本次未识别到'),
    '播放时钟：' + label(clock, info.clockSource, '未知'),
  ].join('\n');
}

module.exports = { SongAlignmentStore, STEP_MS, LIMIT_MS, alignmentLabel, formatLyricDiagnostic };
