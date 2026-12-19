'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { parseLrc } = require('./lyrics');

const MAX_BYTES = 256 * 1024;
const TOO_LARGE = '这份歌词超过 256 KB。请选择单首歌的 LRC 文件。';
const INVALID = '没有读到带时间的歌词。请使用 [00:12.34] 歌词 这样的 LRC 文件。';

function readSmallFile(filename) {
  const fd = fs.openSync(filename, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error('请选择一个 .lrc 文件，而不是文件夹。');
    if (stat.size > MAX_BYTES) throw new Error(TOO_LARGE);
    // Never read an unbounded file, including one that grows after fstat().
    const buf = Buffer.alloc(stat.size + 1);
    let used = 0;
    while (used < buf.length) {
      const n = fs.readSync(fd, buf, used, buf.length - used, used);
      if (!n) break;
      used += n;
    }
    if (used > stat.size) throw new Error('文件正在变化，请稍后重试。');
    return buf.subarray(0, used);
  } finally { fs.closeSync(fd); }
}

function decodeLyrics(buf) {
  const decode = encoding => new TextDecoder(encoding, {fatal:true}).decode(buf);
  let text;
  if (buf[0] === 0xff && buf[1] === 0xfe) text = decode('utf-16le');
  else if (buf[0] === 0xfe && buf[1] === 0xff) text = decode('utf-16be');
  else {
    try { text = decode('utf-8'); }
    catch {
      // Many older Chinese lyric editors saved GBK/GB18030, not UTF-8.
      try { text = decode('gb18030'); }
      catch { throw new Error('无法识别歌词编码。请把文件另存为 UTF-8 再试。'); }
    }
  }
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(text)) throw new Error(INVALID);
  return text.replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '');
}

function parseLocal(text, track) {
  let stamps = 0, expandedSize = 0;
  for (const line of text.split('\n')) {
    const count = (line.match(/\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/g) || []).length;
    stamps += count;
    expandedSize += count * line.length;
    if (line.length > 4096 || stamps > 8000 || expandedSize > 1_000_000)
      throw new Error('这份歌词的单行或时间标签太多，请拆分后再试。');
  }
  const lyric = parseLrc(text, track);
  if (!lyric.lines.length) throw new Error(INVALID);
  // An LRC is a subtitle track, not the authority on the audio's length.
  return { ...lyric, source: 'local', totalMs: 0 };
}

class LocalLyricsStore {
  constructor(directory) { this.directory = directory; }

  _path(key) {
    if (!key || typeof key !== 'string') throw new Error('请先播放一首歌。');
    return path.join(this.directory, createHash('sha256').update(key).digest('hex') + '.lrc');
  }

  has(key) { return !!key && fs.existsSync(this._path(key)); }

  load(track) {
    try {
      const text = decodeLyrics(readSmallFile(this._path(track.songKey)));
      return parseLocal(text, track);
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }

  importFile(track, filename) {
    if (path.extname(filename).toLowerCase() !== '.lrc') throw new Error('请选择扩展名为 .lrc 的文件。');
    const destination = this._path(track.songKey);
    const text = decodeLyrics(readSmallFile(filename));
    if (Buffer.byteLength(text) > MAX_BYTES) throw new Error(TOO_LARGE);
    parseLocal(text, track); // malformed replacements must never displace a working copy
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const temp = destination + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temp, text, { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, destination);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }

  // Only promote after the media bridge confirms a missing field on the
  // *same active song*. Never guess across different known albums. A copy
  // already picked for the fully identified recording wins and is not overwritten.
  refine(previousKey, nextKey) {
    if (!previousKey || !nextKey || previousKey === nextKey) return false;
    if (this.has(nextKey)) return true;
    if (!this.has(previousKey)) return false;
    const from = this._path(previousKey), to = this._path(nextKey);
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    fs.unlinkSync(from);
    return true;
  }

  remove(key) { fs.rmSync(this._path(key), { force: true }); }
}

// The original key is captured before opening the native picker. If playback
// changes while it is open, neither song's saved lyrics are touched.
function createLyricActions({store, player, pick, report}) {
  let choosing = false;
  function current() { return player()?.getPlayerState() || {}; }
  async function choose(key) {
    if (choosing || !key || current().songKey !== key) return false;
    choosing = true;
    try {
      const filename = await pick();
      if (!filename) return false;
      const track = current();
      if (track.songKey !== key) throw new Error('歌曲已经切换，歌词没有导入。请在对应歌曲中重试。');
      store.importFile({ ...track, songKey: track.localLyricsKey || key }, filename);
      return player().refreshLyricsForCurrent(key);
    } catch (err) {
      // System exceptions include file paths; keep the dialog actionable and
      // avoid disclosing the original file path in logs or UI.
      await report(err.code ? '无法读取或保存歌词，请检查文件和本机写入权限。' : err.message);
      return false;
    } finally { choosing = false; }
  }
  async function restore(key) {
    if (!key || current().songKey !== key) return false;
    try {
      store.remove(current().localLyricsKey || key);
      return player().refreshLyricsForCurrent(key);
    } catch {
      await report('无法移除本机歌词副本，请检查本机写入权限。');
      return false;
    }
  }
  return { choose, restore };
}

module.exports = { LocalLyricsStore, createLyricActions, MAX_BYTES };
