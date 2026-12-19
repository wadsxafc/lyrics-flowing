'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const lyrics = require('../backend/lyrics.js');

const KRC_KEY = Buffer.from('404761775e3274475136312dced26e69', 'hex');

function makeKrcBase64(plain) {
  const packed = zlib.deflateSync(Buffer.from(plain, 'utf8'));
  const payload = Buffer.from(packed);
  for (let i = 0; i < payload.length; i++) payload[i] ^= KRC_KEY[i % KRC_KEY.length];
  return Buffer.concat([Buffer.from('krc1', 'latin1'), payload]).toString('base64');
}

const KRC_PLAIN = [
  '[id:$00000000]',
  '[ar:浮词]',
  '[ti:测试歌]',
  '[total:6500]',
  '[offset:0]',
  '[0,1600]<0,200,0>你<200,300,0>好<500,500,0>世界',
  '[1600,1200]<0,200,0>作词：某人',
  '[2800,1500]<0,300,0>再<300,300,0>见',
  '[4300,1000]<0,1000,0>',
].join('\n');

test('decodeKrcBase64 reverses the krc1 XOR + zlib payload', () => {
  assert.equal(lyrics.decodeKrcBase64(makeKrcBase64(KRC_PLAIN)), KRC_PLAIN);
});

test('parseKrc reads word-level timing and drops credit/empty lines', () => {
  const parsed = lyrics.parseKrc(KRC_PLAIN, { title: '测试歌', artist: '浮词' });
  assert.equal(parsed.format, 'krc');
  assert.equal(parsed.hasWordTiming, true);
  assert.equal(parsed.totalMs, 6500);
  assert.deepEqual(
    parsed.lines.map((line) => line.text),
    ['你好世界', '再见']
  );
  assert.equal(parsed.lines[0].start, 0);
  assert.equal(parsed.lines[0].end, 1600);
  assert.deepEqual(parsed.lines[0].words, [
    { text: '你', start: 0, end: 200 },
    { text: '好', start: 200, end: 500 },
    { text: '世界', start: 500, end: 1000 },
  ]);
  assert.equal(parsed.lines[1].start, 2800);
  assert.equal(parsed.lines.some((line) => line.text.includes('作词')), false);
});

test('parseKrc accepts KRC payloads that fall back to plain LRC text', () => {
  const parsed = lyrics.parseKrc('[0,1000]你好\n[1500,1000]再见', {});
  assert.equal(parsed.lines.length, 2);
  assert.equal(parsed.hasWordTiming, false);
  assert.equal(parsed.lines[0].text, '你好');
});

test('parseDownloadedLyrics reads a KRC download (format key, not just fmt)', () => {
  // Regression: downloadLyricsContent stores the format under `format`, while
  // parseDownloadedLyrics used to only look at `fmt`. That silently discarded
  // every word-synced KRC and fell back to the slower line-synced LRC.
  const parsed = lyrics._internal.parseDownloadedLyrics(
    { format: 'krc', content: makeKrcBase64(KRC_PLAIN) },
    { title: '测试歌', artist: '浮词' }
  );
  assert.ok(parsed);
  assert.equal(parsed.format, 'krc');
  assert.equal(parsed.hasWordTiming, true);
  assert.deepEqual(parsed.lines.map((line) => line.text), ['你好世界', '再见']);
});

test('parseDownloadedLyrics still accepts the fmt alias and plain LRC downloads', () => {
  const krc = lyrics._internal.parseDownloadedLyrics(
    { fmt: 'krc', content: makeKrcBase64(KRC_PLAIN) },
    { title: '测试歌', artist: '浮词' }
  );
  assert.equal(krc && krc.format, 'krc');

  const lrcText = '[ti:测试歌]\n[00:01.00]第一句\n[00:03.00]第二句';
  const lrc = lyrics._internal.parseDownloadedLyrics(
    { format: 'lrc', content: Buffer.from(lrcText, 'utf8').toString('base64') },
    { title: '测试歌', artist: '浮词', durationMs: 5000 }
  );
  assert.equal(lrc && lrc.format, 'lrc');
  assert.equal(lrc && lrc.lines.length, 2);
});

test('official lyric candidates outrank third-party uploads with otherwise equal metadata', () => {
  const base = { song: '测试歌', singer: '浮词', duration: 180000, score: 50 };
  const official = lyrics._internal.scoreLyricCandidate(
    { ...base, product_from: '官方推荐歌词' },
    '测试歌',
    '浮词',
    180000
  );
  const thirdParty = lyrics._internal.scoreLyricCandidate(
    { ...base, product_from: '第三方歌词' },
    '测试歌',
    '浮词',
    180000
  );
  assert.ok(official > thirdParty);
});

test('version tags are read from parentheticals and dash suffixes', () => {
  const tags = lyrics._internal.extractVersionTags;
  assert.ok(tags('Test Song (Live)').has('live'));
  assert.ok(tags('Test Song (纯音乐)').has('instrumental'));
  assert.ok(tags('Test Song (DJ版)').has('remix'));
  assert.ok(tags('Test Song (Demo Version)').has('demo'));
  assert.ok(tags('Test Song – Stripped').has('acoustic'));
  assert.ok(tags('Test Song (2026 世界巡回演唱会香港站)').has('live'));
  assert.equal(tags('Test Song (feat. DJ Example)').has('remix'), false);
  assert.equal(tags('Test Song (feat. DJ Example)').has('preview'), false);
  assert.equal(tags('Test Song (Clean)').size, 0);
  assert.equal(tags('Test Song (From "Test Movie"|Soundtrack)').size, 0);
});

test('song matching prefers an original studio version over live, remix and pure-music versions', () => {
  const score = (songname, duration = 0) =>
    lyrics._internal.scoreCandidate(
      { songname, singername: '测试歌手', duration },
      '测试歌曲',
      '测试歌手',
      0
    ).score;
  const original = score('测试歌曲', 296);
  const live = score('测试歌曲 (Live)', 238);
  const remix = score('测试歌曲 (DJ版)', 407);
  const pure = score('测试歌曲 (纯音乐)', 213);
  assert.ok(original > live);
  assert.ok(live > remix);
  assert.ok(pure < 40);
});

test('requested live versions outrank studio and preview versions', () => {
  const score = (songname) =>
    lyrics._internal.scoreCandidate(
      { songname, singername: '测试歌手', duration: 180 },
      '测试歌曲 (Live)',
      '测试歌手',
      0
    ).score;
  const live = score('测试歌曲 (Live)');
  const studio = score('测试歌曲');
  const preview = score('测试歌曲 (试听)');
  assert.ok(live > studio);
  assert.ok(live > preview);
  assert.ok(studio > preview);
});

test('matching album metadata breaks ties between same-name recordings', () => {
  const score = (albumName, lookupAlbum) =>
    lyrics._internal.scoreCandidate(
      { songname: 'Test Song', singername: 'Test Artist', album_name: albumName, duration: 200 },
      'Test Song',
      'Test Artist',
      0,
      lookupAlbum
    );
  const right = score('测试专辑', '测试专辑');
  const wrongAlbum = score('另一个现场', '测试专辑');
  assert.ok(right.score > wrongAlbum.score);
  assert.ok(right.albumScore > 0);
  assert.equal(wrongAlbum.albumScore, 0);

  assert.equal(lyrics.albumsCompatible('《测试专辑》', '测试专辑'), true);
  assert.equal(lyrics.albumsCompatible('测试专辑', '另一个专辑'), false);
  assert.equal(lyrics.albumsCompatible('', '测试专辑'), true);
});

const LRC = [
  '[ti:测试歌]',
  '[ar:浮词]',
  '[offset:500]',
  '[00:01.00]第一句',
  '[00:03.00][00:05.00]重复句',
  '[00:07.00]<00:07.00>逐<00:07.50>字',
  '[00:09.00]Lyrics by：Someone',
  '[00:11.00]作词：某人',
  '[00:13.00]最后一句',
].join('\n');

test('parseLrc supports offsets, repeated timestamps and enhanced tags', () => {
  const parsed = lyrics.parseLrc(LRC, { title: '测试歌', artist: '浮词', durationMs: 16000 });
  assert.equal(parsed.format, 'lrc');
  assert.equal(parsed.hasWordTiming, false);
  assert.deepEqual(
    parsed.lines.map((line) => line.text),
    ['第一句', '重复句', '重复句', '逐字', '最后一句']
  );
  assert.deepEqual(
    parsed.lines.map((line) => line.start),
    [1500, 3500, 5500, 7500, 13500]
  );
  assert.equal(parsed.lines[0].end, 3500);
  assert.equal(parsed.lines[4].end, 16000);
});

test('credit-like lines are filtered in both Chinese and English', () => {
  assert.equal(lyrics._internal.looksLikeCredit('作词：测试作者'), true);
  assert.equal(lyrics._internal.looksLikeCredit('Lyrics by：测试作者'), true);
  assert.equal(lyrics._internal.looksLikeCredit('Composed by：测试作者'), true);
  assert.equal(lyrics._internal.looksLikeCredit('故事的小黄花'), false);
});

test('splitTitleArtist handles "Artist - Title" and keeps normal titles', () => {
  assert.deepEqual(lyrics.splitTitleArtist('测试歌手 - 测试歌曲', ''), {
    title: '测试歌曲',
    artist: '测试歌手',
  });
  assert.deepEqual(lyrics.splitTitleArtist('测试歌曲', '测试歌手'), {
    title: '测试歌曲',
    artist: '测试歌手',
  });
  assert.deepEqual(lyrics.splitTitleArtist('测试歌曲 - 测试歌手', '测试歌手'), {
    title: '测试歌曲',
    artist: '测试歌手',
  });
  assert.deepEqual(lyrics.splitTitleArtist('Can’t Test This', 'Test Artist'), {
    title: 'Can’t Test This',
    artist: 'Test Artist',
  });
});

test('Kugou requests are restricted to the allow-listed hosts', async () => {
  await assert.rejects(() => lyrics.kugouRequest('https://example.com/song'), /仅允许请求酷狗官方接口/);
  await assert.rejects(() => lyrics.kugouRequest('http://mobilecdn.kugou.com/api'), /仅允许请求酷狗官方接口/);
});
