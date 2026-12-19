'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  PlayerService,
  PlaybackClock,
  IniCheckpointSync,
  UiTimeSync,
  KugouIniReader,
  iniTitleMatchesSong,
  isLikelySameTrack,
  makeSongKey,
} = require('../backend/player.js');

test('PlaybackClock advances only while playing and survives pause/resume', () => {
  const clock = new PlaybackClock(1000);
  clock.reset(5000, 1000, true);
  assert.equal(clock.positionAt(3000), 7000);

  clock.setPlaying(false, 3000);
  assert.equal(clock.positionAt(9000), 7000);

  clock.setPlaying(true, 9000);
  assert.equal(clock.positionAt(10500), 8500);

  clock.setDuration(8000);
  assert.equal(clock.positionAt(20000), 8000);
});

test('PlaybackClock sync uses the checkpoint time as its anchor', () => {
  const clock = new PlaybackClock(0);
  clock.reset(0, 0, true);
  // A checkpoint was written 2s ago with position 30s.
  clock.sync(30000, 8000, true);
  assert.equal(clock.positionAt(10000), 32000);
});

test('PlaybackClock freezes when synced while paused', () => {
  const clock = new PlaybackClock(0);
  clock.sync(45000, 2000, false);
  assert.equal(clock.positionAt(50000), 45000);
});

test('late KuGou checkpoints do not pull the local lyric clock backwards', () => {
  const sync = new IniCheckpointSync();
  // KuGou starts writing its first checkpoint a few seconds after the song
  // starts. The local timeline (the 3.5s here) already knew the correct time.
  let r = sync.observe('song', 0, 3500);
  assert.equal(r.sync, false);
  assert.equal(r.first, true);
  assert.ok(r.leadMs >= 3000 && r.leadMs <= 4000);

  // Every 30s the saved position is still behind the local timeline. Keep the
  // lyrics on the local clock instead of snapping backwards.
  r = sync.observe('song', 30340, 33500);
  assert.equal(r.sync, false);
  assert.equal(r.adopted, false);
  r = sync.observe('song', 60658, 63500);
  assert.equal(r.sync, false);
  assert.equal(sync.position, 60658);
  assert.equal(sync.localAt, 63500);

  // Unchanged checkpoints are ignored (the 100ms poll calls this constantly).
  assert.equal(sync.observe('song', 60658, 63500), null);
});

test('checkpoint save-lag jitter never moves the local clock', () => {
  const sync = new IniCheckpointSync();
  sync.observe('song', 0, 3500);
  sync.observe('song', 30340, 33500); // normal checkpoint

  // KuGou's saved position suddenly trails by ~7s instead of ~3.2s. This is
  // exactly the normal-playback case that used to be mistaken for a seek.
  let r = sync.observe('song', 56500, 63500);
  assert.equal(r.sync, false);
  r = sync.observe('song', 86500, 93500);
  assert.equal(r.sync, false);
  // The local clock must remain untouched even after the lag stays higher.
  assert.equal(sync.localAt, 93500);
  assert.ok(sync.leadMs >= 5000 && sync.leadMs <= 7000);
});

test('a large seek needs two consecutive checkpoints and subtracts the learned delay', () => {
  const sync = new IniCheckpointSync();
  sync.observe('song', 0, 3500);
  sync.observe('song', 30340, 33500); // lead settles around 3.3s

  // 6.5s of local playback later, the user drags the progress bar back 30s:
  // the checkpoint position is then 30340 + 6500 - 30000 = 6840.
  let r = sync.observe('song', 6840, 40000);
  assert.equal(r.sync, false, 'one checkpoint is not enough to trust a seek');
  assert.equal(sync.localAt, 40000);

  // 30s later the same 30s offset is still present, so confirm the seek.
  r = sync.observe('song', 36840, 70000);
  assert.equal(r.sync, true);
  assert.ok(r.position > 36840);
  assert.ok(r.position < 41000);
  assert.equal(sync.localAt, r.position);
});

test('a one-off stale checkpoint is ignored once normal checkpoints resume', () => {
  const sync = new IniCheckpointSync();
  sync.observe('song', 0, 3500);
  sync.observe('song', 30340, 33500);

  // A single implausible file glitch sets a pending seek...
  let r = sync.observe('song', 0, 40000);
  assert.equal(r.sync, false);
  // ...but a normal checkpoint next time cancels it.
  r = sync.observe('song', 66670, 70000);
  assert.equal(r.sync, false);
  assert.equal(sync.localAt, 70000);
});

test('a checkpoint far ahead of a fresh clock is adopted when the app starts mid-song', () => {
  const sync = new IniCheckpointSync();
  const r = sync.observe('song', 132000, 500);
  assert.equal(r.sync, true);
  assert.equal(r.adopted, true);
  assert.ok(r.position >= 134000 && r.position <= 136000);
});

test('mid-song adoption while paused does not add the playing delay lead', () => {
  const sync = new IniCheckpointSync();
  const r = sync.observe('song', 132000, 500, false);
  assert.equal(r.sync, true);
  assert.equal(r.position, 132000);
});

test('UiTimeSync aligns to the window clock once, then ignores sub-second jitter', () => {
  const sync = new UiTimeSync();
  const now1 = 1_000_000;
  let sample = {
    ok: true,
    windowTitle: '酷狗音乐 歌手 - Song',
    positionMs: 200000,
    durationMs: 220000,
    observedAt: now1 - 300,
  };
  let result = sync.observe(sample, {
    now: now1,
    playing: true,
    clockPosition: 200000,
    knownDurationMs: 220000,
  });
  assert.equal(result, null);
  assert.equal(sync.trackAdopted, false);

  const now2 = now1 + 800;
  sample = { ...sample, observedAt: now2 - 300 };
  result = sync.observe(sample, {
    now: now2,
    playing: true,
    clockPosition: 200800,
    knownDurationMs: 220000,
  });
  assert.ok(result);
  assert.equal(result.positionMs, 200800);
  assert.equal(sync.trackAdopted, true);

  const now3 = now2 + 800;
  result = sync.observe(
    { ...sample, positionMs: 201000, observedAt: now3 - 300 },
    {
      now: now3,
      playing: true,
      clockPosition: 201600,
      knownDurationMs: 220000,
    }
  );
  assert.equal(result, null);
});

test('after initial alignment, UiTimeSync corrects a seek only after two consistent samples', () => {
  const sync = new UiTimeSync();
  sync.trackAdopted = true;
  const now1 = 1_000_000;
  let sample = {
    ok: true,
    windowTitle: '酷狗音乐 - Song',
    positionMs: 60000,
    durationMs: 220000,
    observedAt: now1 - 200,
  };
  let result = sync.observe(sample, {
    now: now1,
    playing: true,
    clockPosition: 100000,
    knownDurationMs: 220000,
    title: 'Song',
  });
  assert.equal(result, null);

  const now2 = now1 + 800;
  sample = {
    ...sample,
    observedAt: now2 - 200,
  };
  result = sync.observe(sample, {
    now: now2,
    playing: true,
    clockPosition: 100800,
    knownDurationMs: 220000,
    title: 'Song',
  });
  assert.ok(result);
  assert.equal(result.positionMs, 60700);
  assert.equal(result.durationMs, undefined);
});

test('UiTimeSync rejects a one-off bad OCR reading once a good one follows', () => {
  const sync = new UiTimeSync();
  sync.trackAdopted = true;
  const now = 2_000_000;
  sync.observe(
    {
      ok: true,
      windowTitle: '酷狗音乐 - Song',
      positionMs: 30000,
      observedAt: now - 200,
    },
    { now, playing: true, clockPosition: 100000, title: 'Song' }
  );
  const result = sync.observe(
    {
      ok: true,
      windowTitle: '酷狗音乐 - Song',
      positionMs: 100000,
      observedAt: now + 600,
    },
    { now: now + 800, playing: true, clockPosition: 100800, title: 'Song' }
  );
  assert.equal(result, null);
});

test('UiTimeSync can synchronize a seek while paused without extrapolating', () => {
  const sync = new UiTimeSync();
  sync.trackAdopted = true;
  const now1 = 3_000_000;
  let sample = {
    ok: true,
    windowTitle: '酷狗音乐 - Song',
    positionMs: 60000,
    observedAt: now1 - 200,
  };
  const first = sync.observe(sample, {
    now: now1,
    playing: false,
    clockPosition: 100000,
    title: 'Song',
  });
  assert.equal(first, null);
  const now2 = now1 + 1000;
  sample = { ...sample, observedAt: now2 - 200 };
  const result = sync.observe(sample, {
    now: now2,
    playing: false,
    clockPosition: 100000,
    title: 'Song',
  });
  assert.ok(result);
  assert.equal(result.positionMs, 60500);
});

test('UiTimeSync adopts an actual duration that differs from the lyric metadata', () => {
  const sync = new UiTimeSync();
  const now = 4_000_000;
  let sample = {
    ok: true,
    windowTitle: '酷狗音乐 - Song',
    positionMs: 100000,
    durationMs: 296000,
    observedAt: now - 200,
  };
  const context = {
    now,
    playing: true,
    clockPosition: 100700,
    knownDurationMs: 250000,
    title: 'Song',
  };
  assert.equal(sync.observe(sample, context), null);

  const now2 = now + 800;
  sample = {
    ...sample,
    positionMs: 101000,
    observedAt: now2 - 200,
  };
  const result = sync.observe(sample, {
    ...context,
    now: now2,
    clockPosition: 101700,
  });
  assert.ok(result);
  assert.equal(result.durationMs, 296000);
  assert.equal(result.positionMs, 101700);
});

test('a new track waits for Kugou window clock to settle before OCR sync', () => {
  const cacheDir = path.join(os.tmpdir(), `lyric-window-ui-settle-test-${process.pid}-${Date.now()}`);
  const service = new PlayerService({ cacheDir, log: () => {} });
  service._loadLyricsAndArt = () => {};
  service.iniReader.read = () => null;
  service._onBridgeState({
    type: 'state',
    sourceAppId: 'kugou',
    title: 'Song A',
    artist: 'Artist',
    album: '',
    status: 'playing',
    positionMs: 0,
    durationMs: 0,
  });
  assert.equal(service.uiEverHadTrack, true);
  assert.equal(service.uiSettleUntil, 0, 'an initial track can adopt OCR immediately');

  service._onBridgeState({
    type: 'state',
    sourceAppId: 'kugou',
    title: 'Song B',
    artist: 'Artist',
    album: '',
    status: 'playing',
    positionMs: 0,
    durationMs: 0,
  });
  const now = Date.now();
  assert.ok(service.uiSettleUntil > now - 1000);
  assert.ok(service.uiSettleUntil <= now + 3000);

  try {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
});

test('PlayerService applies confirmed OCR time corrections end to end', () => {
  const cacheDir = path.join(os.tmpdir(), `lyric-window-ui-apply-test-${process.pid}-${Date.now()}`);
  fs.mkdirSync(cacheDir, { recursive: true });
  const service = new PlayerService({ cacheDir, log: () => {} });
  service._loadLyricsAndArt = () => {};
  service.iniReader.read = () => null;
  const realNow = Date.now;
  const t0 = 10_000_000;
  try {
    Date.now = () => t0;
    service._onBridgeState({
      type: 'state',
      sourceAppId: 'kugou',
      title: 'Song',
      artist: 'Artist',
      album: '',
      status: 'playing',
      positionMs: 0,
      durationMs: 0,
    });
    service.clock.reset(100000, t0, true);

    Date.now = () => t0 + 1000;
    fs.writeFileSync(
      service.uiStateFile,
      JSON.stringify({
        ok: true,
        positionMs: 60000,
        durationMs: 220000,
        observedAt: t0 + 800,
        windowTitle: 'marquee',
      })
    );
    service._pollUiState();
    assert.equal(service.clock.positionAt(t0 + 1000), 101000, 'one sample must not move the clock');

    Date.now = () => t0 + 1800;
    fs.writeFileSync(
      service.uiStateFile,
      JSON.stringify({
        ok: true,
        positionMs: 60000,
        durationMs: 220000,
        observedAt: t0 + 1600,
        windowTitle: 'marquee',
      })
    );
    service._pollUiState();
    assert.equal(service.clock.positionAt(t0 + 1800), 60700);
    assert.ok((service.track.knownDurationMs || 0) >= 220000);
  } finally {
    Date.now = realNow;
    try {
      fs.rmSync(cacheDir, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup */
    }
  }
});

test('KugouIniReader parses the UTF-16 PlaybackState section', () => {
  const dir = path.join(__dirname, '.tmp-ini-test');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'KuGou.ini');
  const text = [
    '[Other]',
    'Foo=bar',
    '[PlaybackState]',
    'LastPlayingSongItem=1',
    'LastPlayingSongPos=30348',
    'LastPlayingTitleName=测试歌手、客座歌手 - 测试歌曲',
    '',
    '[Player]',
    'Volume=44',
  ].join('\r\n');
  fs.writeFileSync(file, Buffer.from('\uFEFF' + text, 'utf16le'));

  const reader = new KugouIniReader(file);
  const snap = reader.read();
  assert.ok(snap);
  assert.equal(snap.position, 30348);
  assert.equal(snap.title, '测试歌手、客座歌手 - 测试歌曲');
  assert.equal(Number.isFinite(snap.mtimeMs), true);
  assert.equal(
    iniTitleMatchesSong(snap.title, { title: '测试歌曲' }),
    true
  );
  assert.equal(iniTitleMatchesSong(snap.title, { title: 'Another Song' }), false);

  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* the workspace policy may keep test files; they are tiny */
  }
});

test('featured-artist metadata refinements do not look like a new song', () => {
  const first = { title: 'Test Song', artist: 'Test Artist、Guest Artist、Another Artist', album: '' };
  const refined = { title: 'Test Song', artist: 'Test Artist', album: '' };
  assert.equal(isLikelySameTrack(first, refined), true);
  assert.equal(isLikelySameTrack(refined, first), true);
  assert.equal(isLikelySameTrack(first, { title: 'Another Song', artist: 'Test Artist', album: '' }), false);
  assert.equal(
    isLikelySameTrack(
      { title: 'Same Title', artist: 'Artist A', album: '' },
      { title: 'Same Title', artist: 'Artist B', album: '' }
    ),
    false
  );
});

test('player keeps its clock through artist refinement, transient opened status and empty-title polls', () => {
  const cacheDir = path.join(os.tmpdir(), `lyric-window-player-test-${process.pid}-${Date.now()}`);
  const service = new PlayerService({ cacheDir, log: () => {} });
  service._loadLyricsAndArt = () => {};
  service.iniReader.read = () => null;

  service._onBridgeState({
    type: 'state',
    title: 'Test Song',
    artist: 'Test Artist、Guest Artist、Another Artist',
    album: '',
    status: 'playing',
    positionMs: 0,
    durationMs: 0,
  });
  const songKey = service.track.songKey;
  const anchor = Date.now();
  service.clock.reset(10000, anchor, true);

  // Featured-artist string is refined shortly after the title appears.
  service._onBridgeState({
    type: 'state',
    title: 'Test Song',
    artist: 'Test Artist',
    album: '',
    status: 'playing',
    positionMs: 0,
    durationMs: 0,
  });
  assert.equal(service.track.songKey, songKey);
  assert.ok(service.clock.positionAt(anchor + 100) >= 10000);
  assert.equal(service.rawStatus, 'playing');

  // A transient Chromium/KuGou loading state must not pause the lyric clock.
  service._onBridgeState({
    type: 'state',
    title: 'Test Song',
    artist: 'Test Artist',
    album: '',
    status: 'opened',
    positionMs: 0,
    durationMs: 0,
  });
  assert.ok(service.clock.positionAt(anchor + 200) >= 10100);
  assert.equal(service.rawStatus, 'playing');

  // Windows can briefly expose the same session with no title while metadata
  // is being repopulated; that should not tear down the current lyrics.
  service._onBridgeState({
    type: 'state',
    title: '',
    artist: '',
    album: '',
    status: 'playing',
    positionMs: 0,
    durationMs: 0,
  });
  assert.ok(service.track);
  assert.equal(service.track.songKey, songKey);
  assert.ok(service.clock.positionAt(anchor + 300) >= 10200);

  try {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
});

test('song keys are stable across whitespace and punctuation differences', () => {
  assert.equal(
    makeSongKey({ title: 'Can’t Test This', artist: 'Test Artist', album: '' }),
    makeSongKey({ title: "Can't Test This", artist: 'test artist', album: '' })
  );
});

test('a conflicting matched duration triggers one forced lyric rematch', () => {
  const service = new PlayerService({
    cacheDir: path.join(os.tmpdir(), `lyric-window-duration-recheck-${process.pid}-${Date.now()}`),
  });
  service._loadLyricsAndArt = () => {};
  const track = { title: 'Test Song', artist: 'Test Artist', songKey: 'Test Song|Test Artist|' };
  service.track = track;
  service.currentSongInfo = { durationMs: 307000 };
  service.actualDurationMs = 214000;
  service.durationRetryDone = false;

  let deletes = 0;
  const replacements = [];
  service.cache.delete = () => {
    deletes += 1;
  };
  service._loadLyricsAndArt = (nextTrack, options) => {
    replacements.push({ nextTrack, options });
  };

  service._maybeRecheckMatchForDuration();
  assert.equal(deletes, 1);
  assert.equal(replacements.length, 1);
  assert.equal(replacements[0].nextTrack, track);
  assert.deepEqual(replacements[0].options, { force: true });
  assert.equal(service.durationRetryDone, true);

  service._maybeRecheckMatchForDuration();
  assert.equal(deletes, 1);
  assert.equal(replacements.length, 1);
});
