'use strict';

/**
 * KuGou lyrics client + KRC/LRC parsers.
 *
 * The unofficial KuGou endpoints used here are the same public web endpoints the
 * KuGou website uses for search and lyric display.  They need no login.  Every
 * request is restricted to known KuGou hosts.  Note that those hosts occasionally
 * present a CDN certificate whose hostname does not match, so we keep normal CA
 * validation but waive only the hostname identity check for this allow-list.
 */

const https = require('node:https');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { URL } = require('node:url');

const KUGOU_HOSTS = new Set([
  'mobilecdn.kugou.com',
  'songsearch.kugou.com',
  'krcs.kugou.com',
  'lyrics.kugou.com',
  'imge.kugou.com',
]);

const KRC_KEY = Buffer.from('404761775e3274475136312dced26e69', 'hex');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

function isAllowedKugouUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && KUGOU_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Minimal HTTPS GET wrapper.  We use node:https (instead of fetch) so we can
 * waive the hostname-only check for KuGou's CDN while still validating the chain.
 */
function kugouRequest(rawUrl, options = {}) {
  const { timeoutMs = 12000, binary = false, signal, maxRedirects = 3, headers = {} } = options;

  return new Promise((resolve, reject) => {
    let redirects = 0;
    let settled = false;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };

    const abort = () => finish(reject, Object.assign(new Error('请求已取消'), { code: 'ABORT_ERR' }));

    if (signal) {
      if (signal.aborted) return abort();
      signal.addEventListener('abort', abort, { once: true });
    }

    const start = (url) => {
      if (!isAllowedKugouUrl(url)) {
        return finish(reject, new Error('仅允许请求酷狗官方接口'));
      }
      let req;
      try {
        req = https.get(
          url,
          {
            headers: {
              'User-Agent': UA,
              Accept: '*/*',
              'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
              Referer: 'https://www.kugou.com/',
              ...headers,
            },
            timeout: timeoutMs,
            // CA chain is still verified by Node; only the hostname check is waived.
            checkServerIdentity: () => undefined,
          },
          (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
              res.resume();
              if (++redirects > maxRedirects) {
                return finish(reject, new Error('重定向次数过多'));
              }
              let next;
              try {
                next = new URL(res.headers.location, url).toString();
              } catch {
                return finish(reject, new Error('无效的重定向地址'));
              }
              return start(next);
            }

            const chunks = [];
            let size = 0;
            res.on('data', (chunk) => {
              size += chunk.length;
              if (size > 12 * 1024 * 1024) {
                req.destroy();
                return finish(reject, new Error('响应内容过大'));
              }
              chunks.push(chunk);
            });
            res.on('end', () => {
              const buffer = Buffer.concat(chunks);
              finish(resolve, {
                statusCode: res.statusCode || 0,
                headers: res.headers,
                buffer,
                text: binary ? '' : buffer.toString('utf8'),
              });
            });
            res.on('error', (err) => finish(reject, err));
          },
        );
      } catch (err) {
        return finish(reject, err);
      }

      req.on('timeout', () => {
        req.destroy(Object.assign(new Error('请求超时'), { code: 'ETIMEDOUT' }));
      });
      req.on('error', (err) => finish(reject, err));
    };

    start(rawUrl);
  });
}

function decodeEntities(input) {
  if (typeof input !== 'string') return '';
  return input
    .replace(/&#(\d+);/g, (_m, n) => {
      const cp = Number(n);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _m;
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, n) => {
      const cp = parseInt(n, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _m;
    })
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function stripTags(input) {
  return decodeEntities(String(input == null ? '' : input).replace(/<[^>]*>/g, '')).trim();
}

function normalizeText(input) {
  return decodeEntities(String(input == null ? '' : input))
    .normalize('NFKC')
    .toLowerCase()
    .replace(/<[^>]*>/g, '')
    .replace(/[（(【\[][^）)】\]]*[）)】\]]/g, '')
    .replace(/\b(feat\.?|ft\.?)\b.*$/i, '')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

function normalizeTitleOnly(input) {
  return normalizeText(input);
}

function normalizeArtistName(input) {
  return normalizeText(input);
}

function splitArtists(input) {
  return String(input || '')
    .split(/[、,，/&;；]|(?:\s+(?:feat\.?|ft\.?)\s+)/i)
    .map((x) => x.trim())
    .filter(Boolean);
}

function bigramSet(str) {
  const chars = Array.from(str);
  const set = new Set();
  if (chars.length <= 1) {
    if (chars.length === 1) set.add(chars[0]);
    return set;
  }
  for (let i = 0; i < chars.length - 1; i++) set.add(chars[i] + chars[i + 1]);
  return set;
}

function diceSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0;
  const A = bigramSet(a);
  const B = bigramSet(b);
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return (2 * inter) / (A.size + B.size);
}

function cleanTitleForSearch(title) {
  // "Song (Live)" and "Song - Remastered 2011" should still match "Song".
  return String(title || '')
    .replace(/\s*[（(【\[][^）)】\]]*(?:live|现场|版|remaster|伴奏|instrumental|demo)[^）)】\]]*[）)】\]]\s*/gi, ' ')
    .replace(/\s+-\s*(?:live|remaster(?:ed)?|demo|伴奏|纯音乐).*$/i, ' ')
    .trim();
}

// Version descriptors such as "(Live)", "(纯音乐)", "(DJ Tozs版)" and
// "– Stripped" are deliberately removed for the broad search query, but they
// must still decide WHICH search result we pick. Otherwise a studio track can
// be paired with a live/remix/instrumental version (and its cover/lyrics).
const VERSION_RULES = [
  {
    tag: 'instrumental',
    re: /纯音乐|伴奏|演奏版|钢琴版|吉他版|八音盒|消音|卡拉\s*ok|ktv|instrumental|karaoke|backing\s*track|piano\s*version|guitar\s*version/i,
  },
  {
    tag: 'preview',
    re: /试听|预览|铃声|片段|preview|ringtone/i,
  },
  {
    tag: 'live',
    re: /\blive\b|现场|演唱会|音乐会|巡演|巡回|concert|unplugged/i,
  },
  {
    tag: 'remix',
    re: /\bremix\b|\brmx\b|混音|串烧|\bsped\s*up\b|\bslowed\b|\bnightcore\b|\b8d\b|\bbass\s*boost(?:ed)?\b/i,
  },
  {
    // A parenthetical that starts with "DJ" is a DJ version; "feat. DJ X"
    // must not be mistaken for one.
    tag: 'remix',
    re: /^\s*dj(?=\b|[\s._-]|[\u4e00-\u9fff])/i,
  },
  {
    tag: 'demo',
    re: /\bdemo\b|小样/i,
  },
  {
    tag: 'acoustic',
    re: /\bacoustic\b|\bstripped\b|不插电/i,
  },
  {
    tag: 'cover',
    re: /\bcover\b|翻唱/i,
  },
];

const VERSION_TAG_PENALTY = {
  instrumental: 120,
  preview: 120,
  remix: 36,
  cover: 30,
  live: 28,
  demo: 24,
  acoustic: 18,
};

function versionBlocks(rawTitle) {
  const text = stripTags(rawTitle);
  const blocks = [];
  const parenthetical = /[（(【\[]([^）)】\]]*)[）)】\]]/g;
  let match;
  while ((match = parenthetical.exec(text))) blocks.push(match[1]);
  const tail = /(?:^|\s)[-–—]\s*([^-–—]+)$/.exec(text);
  if (tail) blocks.push(tail[1]);
  return blocks;
}

function extractVersionTags(rawTitle) {
  const tags = new Set();
  for (const block of versionBlocks(rawTitle)) {
    for (const rule of VERSION_RULES) {
      if (rule.re.test(block)) tags.add(rule.tag);
    }
  }
  return tags;
}

function versionMatchInfo(requestedTitle, candidateTitle) {
  const wanted = extractVersionTags(requestedTitle);
  const got = extractVersionTags(candidateTitle);
  let penalty = 0;
  for (const tag of got) {
    if (!wanted.has(tag)) penalty += VERSION_TAG_PENALTY[tag] || 20;
  }
  for (const tag of wanted) {
    if (!got.has(tag)) penalty += VERSION_TAG_PENALTY[tag] || 20;
  }
  return { penalty, wanted, got };
}

function albumMatchScore(actualAlbum, candidateAlbum) {
  const a = normalizeText(actualAlbum);
  const b = normalizeText(candidateAlbum);
  if (!a || !b) return 0;
  if (a === b) return 18;
  if (a.includes(b) || b.includes(a)) return 9;
  return diceSimilarity(a, b) >= 0.65 ? 5 : 0;
}

function albumsCompatible(actualAlbum, candidateAlbum) {
  const a = normalizeText(actualAlbum);
  const b = normalizeText(candidateAlbum);
  if (!a || !b) return true;
  return albumMatchScore(a, b) > 0;
}

function splitTitleArtist(title, artist) {
  let t = String(title || '').trim();
  let a = String(artist || '').trim();
  const parts = t.split(/\s+-\s+/);
  if (!a && parts.length >= 2) {
    a = parts[0].trim();
    t = parts.slice(1).join(' - ').trim();
  } else if (a && parts.length >= 2) {
    const first = normalizeText(parts[0]);
    const last = normalizeText(parts[parts.length - 1]);
    const wanted = normalizeText(a);
    if (first && wanted && (first === wanted || first.includes(wanted))) {
      // "Artist - Title"
      t = parts.slice(1).join(' - ').trim();
    } else if (last && wanted && (last === wanted || last.includes(wanted))) {
      // "Title - Artist"
      t = parts.slice(0, -1).join(' - ').trim();
    }
  }
  return { title: t, artist: a };
}

function scoreCandidate(candidate, title, artist, durationMs, album = '') {
  if (!candidate) return { score: -1, titleStrong: false };
  const rawCandidateTitle = stripTags(candidate.songname || candidate.song || '');
  const cTitle = cleanTitleForSearch(rawCandidateTitle);
  const cArtist = stripTags(candidate.singername || candidate.singer || '');
  const wantedTitle = normalizeText(cleanTitleForSearch(title));
  const gotTitle = normalizeText(cTitle);
  if (!gotTitle) return { score: -1, titleStrong: false };

  const version = versionMatchInfo(title, rawCandidateTitle);
  const albumScore = albumMatchScore(album, candidate.album || candidate.album_name || '');

  let titleSim = diceSimilarity(wantedTitle, gotTitle);
  let titleScore = 0;
  if (wantedTitle === gotTitle) {
    titleScore = 80;
    titleSim = 1;
  } else if (wantedTitle.includes(gotTitle) || gotTitle.includes(wantedTitle)) {
    titleScore = 55 + titleSim * 20;
  } else if (titleSim >= 0.55) {
    titleScore = titleSim * 60;
  } else {
    return { score: -1, titleStrong: false };
  }

  let artistScore = 0;
  const wantedArtists = splitArtists(artist).map(normalizeArtistName).filter(Boolean);
  const gotArtists = splitArtists(cArtist).map(normalizeArtistName).filter(Boolean);
  if (wantedArtists.length && gotArtists.length) {
    let hits = 0;
    for (const w of wantedArtists) {
      if (gotArtists.some((g) => g === w || g.includes(w) || w.includes(g))) hits++;
    }
    artistScore = Math.min(25, (hits / wantedArtists.length) * 25);
    if (hits === 0) artistScore = -8;
  }

  let durationScore = 0;
  const cDurMs = Number(candidate.duration) * 1000;
  if (durationMs && cDurMs > 0) {
    const diff = Math.abs(cDurMs - durationMs);
    if (diff <= 2000) durationScore = 16;
    else if (diff <= 6000) durationScore = 10;
    else if (diff <= 15000) durationScore = 3;
    else if (diff > 30000) durationScore = -12;
    if (cDurMs < 35000) durationScore -= 25; // 30-second previews and ringtones
  } else if (cDurMs > 0 && cDurMs < 35000) {
    durationScore = -20;
  }

  return {
    score: titleScore + artistScore + durationScore + albumScore - version.penalty,
    titleStrong: titleScore > 0,
    titleSim,
    albumScore,
    versionPenalty: version.penalty,
    versionTags: Array.from(version.got),
    wantedVersionTags: Array.from(version.wanted),
  };
}

async function searchKugouSong({ title, artist, durationMs = 0, actualDurationMs = 0, album = '', signal } = {}) {
  const parts = splitTitleArtist(title, artist);
  const queryTitle = cleanTitleForSearch(parts.title);
  const queryArtist = parts.artist;
  const keywords = [];
  if (queryTitle) keywords.push(`${queryTitle} ${queryArtist}`.trim());
  if (queryTitle && queryArtist) keywords.push(queryTitle);
  if (!keywords.length) return { best: null, candidates: [] };

  // Query with "title + artist" and with "title" alone, then rank the merged
  // candidate set. Stopping at the first query hid good originals that only
  // appeared in the broader query.
  let lastError = null;
  const merged = new Map();
  for (const keyword of keywords) {
    const url = `https://mobilecdn.kugou.com/api/v3/search/song?format=json&keyword=${encodeURIComponent(keyword)}&page=1&pagesize=12&showtype=1`;
    try {
      const res = await kugouRequest(url, { signal, timeoutMs: 9000 });
      if (res.statusCode !== 200) throw new Error(`酷狗搜索返回 HTTP ${res.statusCode}`);
      const json = JSON.parse(res.text);
      const list = json && json.data && Array.isArray(json.data.info) ? json.data.info : [];
      const pageCandidates = list.map((item) => ({
        raw: item,
        hash: String(item.hash || '').toLowerCase(),
        title: stripTags(item.songname || ''),
        artist: stripTags(item.singername || ''),
        album: stripTags(item.album_name || ''),
        durationSec: Number(item.duration) || 0,
        durationMs: (Number(item.duration) || 0) * 1000,
        albumId: item.album_id || '',
        coverUrl: (() => {
          const cover = item.trans_param && item.trans_param.union_cover;
          return cover ? String(cover).replace(/\{size\}/g, '1080').replace(/^http:/, 'https:') : '';
        })(),
        keyword,
        score: 0,
        titleSim: 0,
      })).filter((x) => x.hash && x.title);

      for (const c of pageCandidates) {
        Object.assign(c, scoreCandidate(c.raw, parts.title, queryArtist, durationMs, album));
        const existing = merged.get(c.hash);
        if (!existing || c.score > existing.score) merged.set(c.hash, c);
      }
    } catch (err) {
      if (err && err.code === 'ABORT_ERR') throw err;
      lastError = err;
    }
  }

  const candidates = Array.from(merged.values()).sort((a, b) => b.score - a.score);
  const wanted = { title: parts.title, artist: queryArtist, durationMs: actualDurationMs };
  const best = candidates.find(c => c.titleStrong && c.score > 40 && !recordingConflict(wanted, c)) || null;
  if (best) return { best, candidates, keyword: best.keyword || keywords[0] };
  if (lastError && !candidates.length) {
    const err = new Error(`酷狗歌曲搜索失败：${lastError.message}`);
    err.cause = lastError;
    throw err;
  }
  return { best: null, candidates, keyword: keywords[0] || '' };
}

function decodeKrcBase64(content) {
  const raw = Buffer.from(String(content || ''), 'base64');
  if (raw.length < 4) throw new Error('KRC 内容为空');
  if (raw.subarray(0, 4).toString('latin1') !== 'krc1') {
    // Some responses contain a ready-to-use document instead of a KRC payload.
    return raw.toString('utf8').replace(/^\uFEFF/, '');
  }
  const payload = Buffer.from(raw.subarray(4));
  for (let i = 0; i < payload.length; i++) payload[i] ^= KRC_KEY[i % KRC_KEY.length];
  return zlib.inflateSync(payload).toString('utf8').replace(/^\uFEFF/, '');
}

const CREDIT_RE = new RegExp(
  '^(?:' +
    '(?:作词|作曲|编曲|填词|词|曲|词曲|制作人|监制|混音|录音|母带|和声|吉他|贝斯|鼓|弦乐|出品|发行|总策划|统筹|策划|演唱|原唱|翻唱|OP|SP)' +
    '|(?:lyrics?|words?|written|composed|composer|music|arranged|arranger|produced|producer|mixed|mixing|recorded|recording|mastered|mastering|' +
    'vocals?|guitars?|bass|drums?|strings?|publisher|publishing|op|sp)(?:\\s+by)?' +
    ')' +
    '\\s*[:：]',
  'i'
);

function looksLikeCredit(text) {
  return CREDIT_RE.test(String(text || '').trim());
}

function parseTimeText(text) {
  const m = /^(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?$/.exec(text.trim());
  if (!m) return null;
  let frac = 0;
  if (m[3]) frac = m[3].length === 1 ? Number(m[3]) * 100 : m[3].length === 2 ? Number(m[3]) * 10 : Number(m[3]);
  return Number(m[1]) * 60000 + Number(m[2]) * 1000 + frac;
}

/**
 * Parse KuGou KRC text.  KRC lines look like:
 *   [29269,2884]<0,354,0>故<354,401,0>事<755,458,0>的
 * where the line header is [startMs,durationMs] and each word tag is
 * <offsetMs,durationMs,0>.  Offsets are relative to the line start.
 */
function parseKrc(text, options = {}) {
  const raw = String(text || '').replace(/^\uFEFF/, '');
  const { title = '', artist = '', durationMs = 0 } = options;
  // A KRC offset applies to the whole file, even after the timed rows.
  const offsetMatch = /^[ \t]*\[offset[ \t]*:[ \t]*([+-]?\d+)[ \t]*\]/im.exec(raw);
  const offsetMs = offsetMatch ? Number(offsetMatch[1]) || 0 : 0;
  let totalMs = 0;

  const lines = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const total = /^\[total:(\d+)\]$/i.exec(trimmed);
    if (total) {
      totalMs = Number(total[1]) || 0;
      continue;
    }

    const lineMatch = /^\[(\d+),(\d+)\](.*)$/.exec(trimmed);
    if (!lineMatch) continue;
    const start = Number(lineMatch[1]);
    const duration = Number(lineMatch[2]);
    const body = lineMatch[3];

    const words = [];
    const wordRe = /<(\d+),(\d+),\d+>([^<]*)/g;
    let wm;
    while ((wm = wordRe.exec(body)) !== null) {
      const wStart = start + Number(wm[1]);
      const wDur = Number(wm[2]);
      const wText = decodeEntities(wm[3]);
      words.push({
        text: wText,
        // Keep pre-zero word coordinates. Flattening them to zero would
        // make a syllable that finished before the track appear sung at 0ms.
        start: wStart + offsetMs,
        end: wStart + offsetMs + Math.max(1, wDur),
      });
    }

    const cleanWords = words.filter((w) => w.text.length > 0);
    let displayText = (cleanWords.length ? cleanWords.map((w) => w.text).join('') : stripTags(body)).trim();
    if (!displayText) continue;

    const shiftedStart = start + offsetMs;
    const lineEnd = shiftedStart + (duration || Math.max(1200, displayText.length * 500));
    if (lineEnd <= 0) continue;

    lines.push({
      start: Math.max(0, shiftedStart),
      end: lineEnd,
      shiftedStart,
      text: displayText,
      words: cleanWords.length
        ? cleanWords.map((w) => ({
            text: w.text,
            start: w.start,
            end: w.end,
          }))
        : undefined,
      order: lines.length,
    });
  }

  lines.sort((a, b) => a.shiftedStart - b.shiftedStart || a.order - b.order);
  // Remove a tiny amount of KRC noise: duplicate timestamps with empty text.
  const seen = new Set();
  const deduped = [];
  for (const line of lines) {
    const key = `${line.start}|${line.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(line);
  }

  // Assign ends when KRC durations are missing, never letting two timed lines overlap.
  for (let i = 0; i < deduped.length; i++) {
    const line = deduped[i];
    const nextStart = deduped[i + 1] ? deduped[i + 1].start : totalMs || durationMs || 0;
    if (!line.end || line.end <= line.start) {
      line.end = nextStart > line.start ? nextStart : line.start + Math.max(1500, line.text.length * 500);
    }
  }

  const candidateTitle = title || firstTag(raw, 'ti');
  const candidateArtist = artist || firstTag(raw, 'ar');
  const filtered = dropCredits(deduped, candidateTitle, candidateArtist);
  const finished = filtered.map((line, index) => ({
    start: line.start,
    end: line.end,
    text: line.text,
    ...(line.words ? { words: line.words } : {}),
    index,
  }));
  return {
    format: 'krc',
    lines: finished,
    hasWordTiming: finished.some((l) => Array.isArray(l.words) && l.words.length > 0),
    totalMs: totalMs || durationMs || 0,
    offsetMs,
  };
}

function firstTag(text, name) {
  const m = new RegExp(`^\\[${name}:([^\\]]*)\\]`, 'im').exec(text);
  return m ? m[1].trim() : '';
}

function dropCredits(lines, title = '', artist = '') {
  const titleNorm = normalizeText(title);
  const artistNorm = normalizeText(artist);
  return lines.filter((line, index) => {
    if (!line.text) return false;
    if (looksLikeCredit(line.text)) return false;
    // A leading "Artist - Title" heading is metadata, not a lyric.
    if (index < 3 && /\s+-\s+/.test(line.text) && titleNorm) {
      const tail = line.text.split(/\s+-\s+/).slice(1).join(' - ');
      if (normalizeText(tail) === titleNorm || normalizeText(line.text).includes(titleNorm)) return false;
      if (artistNorm && normalizeText(line.text.split(/\s+-\s+/)[0]) === artistNorm) return false;
    }
    return true;
  });
}

function parseLrc(text, options = {}) {
  const raw = String(text || '').replace(/^\uFEFF/, '');
  const { title = '', artist = '', durationMs = 0 } = options;
  let offsetMs = 0;
  const offsetMatch = /^[ \t]*\[offset[ \t]*:[ \t]*([+-]?\d+)[ \t]*\]/im.exec(raw);
  if (offsetMatch) offsetMs = Number(offsetMatch[1]) || 0;
  const totalMatch = /^\[total:(\d+)\]/im.exec(raw);
  const totalMs = totalMatch ? Number(totalMatch[1]) || 0 : 0;

  const collected = [];
  let order = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.includes('[')) continue;
    const stamps = [];
    const re = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
    let m;
    let last = 0;
    while ((m = re.exec(line)) !== null) {
      stamps.push(m);
      last = re.lastIndex;
    }
    if (!stamps.length) continue;
    let body = line.slice(last);
    // Enhanced LRC word tags are timing metadata, not visible text.
    body = body.replace(/<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g, '');
    body = body.replace(/<\d+,\d+,\d+>/g, '');
    const display = decodeEntities(body).trim();
    if (!display) continue;
    for (const stamp of stamps) {
      const minutes = Number(stamp[1]);
      const seconds = Number(stamp[2]);
      let frac = 0;
      if (stamp[3]) {
        const f = stamp[3];
        frac = f.length === 1 ? Number(f) * 100 : f.length === 2 ? Number(f) * 10 : Number(f);
      }
      const start = Math.max(0, minutes * 60000 + seconds * 1000 + frac + offsetMs);
      collected.push({
        start,
        text: display,
        order: order++,
      });
    }
  }

  collected.sort((a, b) => a.start - b.start || a.order - b.order);
  const deduped = [];
  const seen = new Set();
  for (const line of collected) {
    const key = `${line.start}|${line.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(line);
  }

  const ends = [];
  for (let i = 0; i < deduped.length; i++) {
    const line = deduped[i];
    const nextStart = deduped[i + 1] ? deduped[i + 1].start : 0;
    if (nextStart > line.start && nextStart - line.start <= 12000) {
      ends.push(nextStart);
    } else if (nextStart > line.start) {
      ends.push(Math.min(nextStart, line.start + Math.max(5200, Array.from(line.text).length * 750)));
    } else {
      const fallback = totalMs || durationMs || 0;
      ends.push(fallback > line.start ? fallback : line.start + Math.max(5200, Array.from(line.text).length * 750));
    }
  }

  const merged = deduped.map((line, i) => ({ ...line, end: ends[i] }));
  const filtered = dropCredits(merged, title, artist);
  const finalLines = filtered.map((line, index) => ({
    start: line.start,
    end: Math.max(line.start + 400, line.end),
    text: line.text,
    index,
  }));

  return {
    format: 'lrc',
    lines: finalLines,
    hasWordTiming: false,
    totalMs: totalMs || durationMs || 0,
    offsetMs,
  };
}

function scoreLyricCandidate(candidate, title, artist, durationMs) {
  const rawCandidateTitle = stripTags(candidate.song || '');
  const cTitle = normalizeText(rawCandidateTitle);
  const cArtist = normalizeText(stripTags(candidate.singer || ''));
  const wantedTitle = normalizeText(cleanTitleForSearch(title));
  const wantedArtist = normalizeText(artist);
  const version = versionMatchInfo(title, rawCandidateTitle);
  let score = 0;
  if (cTitle === wantedTitle) score += 50;
  else if (cTitle && (cTitle.includes(wantedTitle) || wantedTitle.includes(cTitle))) score += 30;
  else score += diceSimilarity(cTitle, wantedTitle) * 25;
  if (wantedArtist && cArtist) {
    if (normalizeArtistName(cArtist).includes(normalizeArtistName(wantedArtist)) || normalizeArtistName(wantedArtist).includes(normalizeArtistName(cArtist))) score += 15;
    else score += diceSimilarity(normalizeArtistName(cArtist), normalizeArtistName(wantedArtist)) * 8;
  }
  const cDur = Number(candidate.duration) || 0;
  if (durationMs && cDur) {
    const diff = Math.abs(cDur - durationMs);
    if (diff <= 3000) score += 12;
    else if (diff <= 8000) score += 5;
    else if (diff > 20000) score -= 6;
  }
  score += Math.max(0, Math.min(10, (Number(candidate.score) || 0) / 10));
  // KuGou's own desktop player is built around its "官方推荐歌词" dataset.
  // Preferring it keeps line/word timings aligned with what is actually sung
  // (third-party uploads can differ by a few hundred milliseconds).
  const source = String(candidate.product_from || '');
  if (/官方/.test(source)) score += 18;
  else if (/ugc/i.test(source)) score -= 2;
  return score - version.penalty;
}

async function downloadLyricsContent({ id, accesskey, fmt, signal }) {
  const url = `https://lyrics.kugou.com/download?ver=1&client=pc&id=${encodeURIComponent(id)}&accesskey=${encodeURIComponent(accesskey)}&fmt=${fmt}&charset=utf8`;
  const res = await kugouRequest(url, { signal, timeoutMs: 12000 });
  if (res.statusCode !== 200) return null;
  let json;
  try {
    json = JSON.parse(res.text);
  } catch {
    return null;
  }
  if (!json || Number(json.status) !== 200 || !json.content) return null;
  return { content: json.content, format: fmt, json };
}

// Some catalog entries are real instrumental recordings, while other entries
// return a timed service notice under vocal metadata. A notice alone isn't
// synchronized lyrics. Keep legitimate one-line lyrics and a user-imported LRC.
function isInstrumentalNotice(value) {
  const text = stripTags(value).normalize('NFKC')
    .replace(/[純樂請賞無詞該為]/gu, ch => ({純:'纯',樂:'乐',請:'请',賞:'赏',無:'无',詞:'词',該:'该',為:'为'})[ch])
    .replace(/[^\p{L}\p{N}]+/gu, '');
  return /^(?:(?:本曲|本歌曲|该歌曲|此歌曲|此曲)为)?(?:没有填词的)?(?:纯音乐|伴奏)(?:请(?:您)?欣赏|无歌词|暂无歌词|暂时没有歌词)$/u.test(text);
}

function usableAutomaticLyrics(result, onNotice) {
  if (!Array.isArray(result?.lines)) return null;
  let noticeFound = false;
  const lines = result.lines.filter(line => {
    if (typeof line?.text !== 'string' || !line.text.trim()) return false;
    if (!isInstrumentalNotice(line.text)) return true;
    noticeFound = true;
    return false;
  });
  if (noticeFound && typeof onNotice === 'function') onNotice();
  if (!lines.length) return null;
  if (lines.length === result.lines.length) return result;
  return {...result, lines: lines.map((line, index) => ({...line, index})),
    hasWordTiming:lines.some(line => Array.isArray(line.words) && line.words.length > 0)};
}

function artistEvidence(wanted, proposed) {
  const originals = splitArtists(wanted).map(normalizeArtistName).filter(Boolean);
  const candidates = splitArtists(proposed).map(normalizeArtistName).filter(Boolean);
  return {
    known: originals.length > 0,
    conflicts: originals.length > 0 && candidates.length > 0 && !originals.some(a => candidates.includes(a)),
    matches: originals.some(a => candidates.includes(a)),
  };
}

function markedlyDifferentDuration(actualMs, candidateMs) {
  // Reject only against a real playback duration, not against an inferred
  // track length or ambiguous small seconds values.
  return Number.isFinite(actualMs) && actualMs >= 30000 &&
    Number.isFinite(candidateMs) && candidateMs >= 10000 &&
    Math.abs(candidateMs - actualMs) > Math.max(15000, actualMs * 0.15);
}

function recordingConflict(wanted, candidate) {
  if (!candidate) return '';
  if (artistEvidence(wanted.artist, candidate.artist).conflicts) return 'artist';
  if (markedlyDifferentDuration(wanted.durationMs, candidate.durationMs)) return 'duration';
  const versions = versionMatchInfo(wanted.title, candidate.title);
  return [...versions.got].some(tag => !versions.wanted.has(tag)) ? 'version' : '';
}

function lyricCandidateCompatible(candidate, wantedTitle, wantedArtist, pinnedHash, actualDurationMs) {
  const rawTitle = candidate.song || candidate.songname || '';
  const { wanted, got } = versionMatchInfo(wantedTitle, rawTitle);
  if ([...got].some(tag => !wanted.has(tag))) return false;
  if (markedlyDifferentDuration(actualDurationMs, Number(candidate.duration))) return false;

  const artist = artistEvidence(wantedArtist, candidate.singer || candidate.singername || '');
  const title = normalizeText(cleanTitleForSearch(wantedTitle));
  const proposedTitle = normalizeText(cleanTitleForSearch(rawTitle));
  // A guessed hash is useful absent metadata, but never better evidence than
  // an explicit different singer or title in the response.
  if (artist.conflicts || (title && proposedTitle && diceSimilarity(title, proposedTitle) < 0.65)) return false;
  if (pinnedHash) return true;
  return !!title && title === proposedTitle && (!artist.known || artist.matches);
}

function parseDownloadedLyrics(download, options, onNotice) {
  // downloadLyricsContent stores the requested format under `format`; older
  // callers and test fixtures may pass `fmt`. Accept both, otherwise every KRC
  // response silently falls through to the plain-LRC parser and is lost.
  const fmt = String((download && (download.fmt || download.format)) || '').toLowerCase();
  if (fmt === 'krc') {
    let text;
    try {
      text = decodeKrcBase64(download.content);
    } catch {
      return null;
    }
    const trimmed = text.trimStart();
    if (/^[ \t]*\[\d+,\d+\]/m.test(text)) {
      const parsed = usableAutomaticLyrics(parseKrc(text, options), onNotice);
      if (parsed) return parsed;
    }
    // Some songs labelled KRC are actually plain LRC.  Parse that too.
    if (trimmed.includes('[')) {
      return usableAutomaticLyrics(parseLrc(text, options), onNotice);
    }
    return null;
  }

  let text;
  try {
    text = Buffer.from(download.content, 'base64').toString('utf8').replace(/^\uFEFF/, '');
  } catch {
    return null;
  }
  if (!text.trim()) return null;
  return usableAutomaticLyrics(parseLrc(text, options), onNotice);
}

async function getLyricCandidates({ keyword, durationMs = 0, hash = '', signal }) {
  const params = new URLSearchParams({
    ver: '1',
    man: 'yes',
    client: 'pc',
    keyword,
    duration: String(Math.max(0, Math.round(durationMs || 0))),
    hash: hash || '',
  });
  const res = await kugouRequest(`https://krcs.kugou.com/search?${params.toString()}`, {
    signal,
    timeoutMs: 10000,
  });
  if (res.statusCode !== 200) throw new Error(`酷狗歌词搜索返回 HTTP ${res.statusCode}`);
  let json;
  try {
    json = JSON.parse(res.text);
  } catch {
    throw new Error('酷狗歌词搜索返回了无法解析的数据');
  }
  if (!json || Number(json.status) !== 200) {
    return [];
  }
  return Array.isArray(json.candidates) ? json.candidates : [];
}

/**
 * Search KuGou for the current song and fetch synced lyrics.
 * Returns null when genuinely no timed lyrics are available, and throws on
 * network errors so the caller can show a retry state.
 */
async function fetchLyrics({ title, artist, durationMs = 0, actualDurationMs = 0, album = '', signal, songInfo = null, onNotice } = {}) {
  const parts = splitTitleArtist(title, artist);
  const wantedTitle = parts.title;
  const wantedArtist = parts.artist;

  let match = songInfo;
  if (!match) {
    try {
      const result = await searchKugouSong({ title: wantedTitle, artist: wantedArtist, durationMs, actualDurationMs, album, signal });
      match = result.best;
    } catch (err) {
      // Search failing should not prevent us from trying the lyrics endpoint
      // with the title alone; the lyric API can match by keyword itself.
      if (err && err.code === 'ABORT_ERR') throw err;
      match = null;
    }
  }

  if (recordingConflict({title:wantedTitle, artist:wantedArtist, durationMs:actualDurationMs}, match)) match = null;
  const finalDuration = durationMs || (match ? match.durationMs : 0) || 0;
  const hash = match ? match.hash : '';
  const keyword = match
    ? `${match.artist || wantedArtist} - ${match.title || wantedTitle}`.trim()
    : `${wantedArtist} - ${wantedTitle}`.replace(/^\s*-\s*/, '').trim();

  const queries = [];
  if (hash) queries.push({ keyword, durationMs: finalDuration, hash });
  // A matched hash can itself return the instrumental notice. Search without
  // that pin before giving up, even when its title/artist exactly matched.
  const qualified = [wantedArtist, wantedTitle].filter(Boolean).join(' - ');
  if (qualified) queries.push({ keyword: qualified, durationMs: finalDuration, hash: '' });
  if (wantedTitle && wantedTitle !== qualified) {
    queries.push({ keyword: wantedTitle, durationMs: finalDuration, hash: '' });
  }

  let lastError = null;
  for (const query of queries) {
    if (query.keyword.replace(/[\s-]/g, '') === '') continue;
    let candidates;
    try {
      candidates = await getLyricCandidates({ ...query, signal });
    } catch (err) {
      if (err && err.code === 'ABORT_ERR') throw err;
      lastError = err;
      continue;
    }
    if (!candidates.length) continue;

    const ranked = candidates
      .filter(c => c?.id && c.accesskey && lyricCandidateCompatible(c, wantedTitle, wantedArtist, query.hash, actualDurationMs))
      .map((c) => ({ c, score: scoreLyricCandidate(c, wantedTitle, wantedArtist, finalDuration) }))
      .sort((a, b) => b.score - a.score)
      .map((x) => x.c);

    // Try the best three candidates; one may have broken or non-synced content.
    for (const candidate of ranked.slice(0, 3)) {
      if (!candidate.id || !candidate.accesskey) continue;
      for (const fmt of ['krc', 'lrc']) {
        try {
          const download = await downloadLyricsContent({
            id: candidate.id,
            accesskey: candidate.accesskey,
            fmt,
            signal,
          });
          if (!download) continue;
          const parsed = parseDownloadedLyrics(download, {
            title: wantedTitle,
            artist: wantedArtist,
            durationMs: finalDuration,
          }, onNotice);
          if (parsed && parsed.lines.length) {
            // The pin that started a lookup isn't proof it supplied the lyrics.
            // Report the actual recording candidate so later clock metadata can
            // reject a mismatched fallback instead of validating the first hit.
            const pinned = query.hash ? match : null;
            const candidateDuration = Number(candidate.duration);
            const selectedDuration = Number.isFinite(candidateDuration) && candidateDuration >= 10000
              ? candidateDuration : Number(pinned?.durationMs) || 0;
            return {
              source: 'kugou',
              lookupMode: query.hash ? 'hash' : 'metadata',
              format: parsed.format,
              lines: parsed.lines,
              hasWordTiming: parsed.hasWordTiming,
              totalMs: parsed.totalMs || finalDuration,
              matchedSong: {
                title: candidate.song || candidate.songname || pinned?.title || wantedTitle,
                artist: candidate.singer || candidate.singername || pinned?.artist || wantedArtist,
                durationMs: selectedDuration,
                ...(pinned ? {album:pinned.album, hash:pinned.hash, coverUrl:pinned.coverUrl} : {}),
              },
            };
          }
        } catch (err) {
          if (err && err.code === 'ABORT_ERR') throw err;
          lastError = err;
        }
      }
    }
  }

  if (lastError) {
    const err = new Error(`获取歌词失败：${lastError.message}`);
    err.code = 'LYRICS_NETWORK';
    err.cause = lastError;
    throw err;
  }
  return null;
}

function cacheKeyForSong({ title, artist, durationMs, album = '' }) {
  return crypto
    .createHash('sha1')
    .update(
      `${normalizeText(title)}|${normalizeArtistName(artist)}|${normalizeText(album)}|${Math.round((durationMs || 0) / 1000)}`
    )
    .digest('hex');
}

module.exports = {
  KUGOU_HOSTS,
  kugouRequest,
  decodeEntities,
  stripTags,
  normalizeText,
  splitArtists,
  splitTitleArtist,
  cleanTitleForSearch,
  searchKugouSong,
  decodeKrcBase64,
  parseKrc,
  parseLrc,
  fetchLyrics,
  usableAutomaticLyrics,
  recordingConflict,
  cacheKeyForSong,
  albumsCompatible,
  albumMatchScore,
  _internal: {
    scoreCandidate,
    scoreLyricCandidate,
    extractVersionTags,
    versionMatchInfo,
    albumsCompatible,
    albumMatchScore,
    looksLikeCredit,
    dropCredits,
    diceSimilarity,
    parseTimeText,
    parseDownloadedLyrics,
  },
};
