'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {PlayerService} = require('../backend/player');

function fixture(t, initial = {}) {
  const epoch = 10_000_000;
  let now = epoch;
  let sequence = 0;
  let checkpoint = null;
  let checkpointReads = 0;
  t.mock.method(Date, 'now', () => now);
  const player = new PlayerService();
  player._loadLyricsAndArt = () => {};
  player.iniReader.read = () => { checkpointReads++; return checkpoint; };
  function smtc(at, extra) {
    now = epoch + at;
    player._onBridgeState({
      type: 'state', sourceAppId: 'KGMusic.exe', title: 'The Test Ferry',
      artist: 'Fixture', album: '', status: 'playing', positionMs: 0, durationMs: 0,
      timelineUpdatedAt: null, bridgeSequence: ++sequence, ...extra,
    });
  }
  smtc(0, initial);
  return {
    epoch, player, smtc, state: () => player.getPlayerState(),
    samples(received, captured, positionMs, durationMs = 180_000) {
      now = epoch + received;
      const seenAt = epoch + captured;
      player._applyUiSample({ok:true, observedAt:seenAt, positionMs, durationMs,
        captureStartAt:seenAt-14, captureEndAt:seenAt+14});
      return player.getPlayerState();
    },
    checkpoint(at, position) {
      now = epoch + at;
      checkpoint = {title:'Fixture - The Test Ferry', position, mtimeMs:now};
      player._tryApplyIni();
      return player.getPlayerState();
    },
    checkpointReads: () => checkpointReads,
  };
}

function exactStart() {
  return {durationMs:180_000, positionMs:20_000, timelineUpdatedAt:10_000_000};
}

test('a fresh but silent SMTC anchor does not hide a confirmed on-screen seek for 6 seconds', t => {
  const f = fixture(t, exactStart());
  const normalRevision = f.state().positionRevision;
  // KuGou shows intermediate positions while dragging; two mismatching
  // preview frames must not send lyrics chasing the cursor.
  for (const [captured,position] of [[120,87000],[860,29000],
    [1660,71000],[2460,71000]]) {
    assert.equal(f.samples(captured + 150,captured,position).positionRevision,normalRevision);
  }
  // A third independent capture agreeing with the final position can get
  // us out of the old trajectory while the initial system stamp is "fresh".
  const anchor = f.samples(3410,3260,72000);
  assert.equal(anchor.clockSource,'ocr');
  assert.equal(anchor.positionRevision,normalRevision+1);
  assert.ok(Math.abs(anchor.positionMs-72_750) < 250,JSON.stringify(anchor));
});

test('the renderer never receives a new revision for an old same-track SMTC anchor after OCR confirmation', t => {
  const f = fixture(t, exactStart());
  f.samples(7050,6900,92000);
  const sought = f.samples(7850,7700,93000);
  assert.equal(sought.clockSource,'ocr');
  assert.ok(sought.positionMs > 92000);
  // Higher delivery sequence, but the platform sampled the old trajectory.
  f.smtc(8300,{durationMs:180000,positionMs:25500,timelineUpdatedAt:f.epoch+5500});
  assert.equal(f.state().positionRevision,sought.positionRevision);
  assert.ok(f.state().positionMs > 93000);
  // An independently newer exact backward seek is still usable.
  f.smtc(8700,{durationMs:180000,positionMs:3500,timelineUpdatedAt:f.epoch+8650});
  assert.equal(f.state().positionRevision,sought.positionRevision+1);
  assert.equal(f.state().positionMs,3550);
  assert.equal(f.state().clockSource,'smtc');
});

test('paused short seek across a displayed second reanchors; the same second cannot negate an exact clock', t => {
  const f = fixture(t, {...exactStart(), status:'paused', positionMs:10950});
  const start = f.state().positionRevision;
  for (const at of [130,930,1730]) {
    assert.equal(f.samples(at+150,at,10000).positionMs,10950);
  }
  assert.equal(f.samples(2680,2530,11000).positionMs,10950);
  assert.equal(f.samples(3480,3330,11000).positionMs,10950);
  const confirmed=f.samples(4280,4130,11000);
  assert.equal(confirmed.positionMs,11500);
  assert.equal(confirmed.positionRevision,start+1);
  f.samples(5080,4930,11000);
  assert.equal(f.state().positionMs,11500);
  assert.equal(f.state().positionRevision,confirmed.positionRevision);
});

test('two implausible OCR readings cannot override fresh exact Windows progress', t => {
  const f=fixture(t,exactStart());
  const rev=f.state().positionRevision;
  f.samples(430,280,90000);
  assert.equal(f.samples(1230,1080,91000).positionRevision,rev);
  f.smtc(1400,{...exactStart(),positionMs:21350,timelineUpdatedAt:f.epoch+1350});
  const stable=f.samples(2050,1900,21000);
  assert.equal(stable.positionMs,22050);
  assert.equal(stable.clockSource,'smtc');
  assert.equal(stable.positionRevision,rev);
});

test('OCR with a clearly different total length cannot contradict current SMTC', t => {
  const f=fixture(t,{...exactStart(),durationMs:200000});
  const rev=f.state().positionRevision;
  for(const [captured,position] of [[300,90000],[1100,91000],[1900,92000],[2700,93000]]) {
    const state=f.samples(captured+150,captured,position,120000);
    assert.equal(state.positionMs,20000+captured+150);
    assert.equal(state.positionRevision,rev);
    assert.equal(state.durationMs,200000);
  }
  // A one-second difference is normal because the window rounds its duration.
  for(const [captured,position] of [[3500,93000],[4300,94000],[5100,95000],[5900,95000]]) {
    f.samples(captured+90,captured,position,199000);
  }
  assert.equal(f.state().positionRevision,rev+1);
  assert.equal(f.state().durationMs,200000);
  assert.equal(f.state().clockSource,'ocr');
});

test('a correctly projected precise position is not nudged into a rounded OCR midpoint', t => {
  const f=fixture(t,{...exactStart(),positionMs:10170});
  const rev=f.state().positionRevision;
  for(const [received,position] of [[6900,17000],[7700,17000],[8500,18000]]) {
    const state=f.samples(received,received-45,position);
    assert.equal(state.positionMs,10170+received);
    assert.equal(state.positionRevision,rev);
  }
});

test('stale Windows source does not cut off the only fallback when the player window is unavailable',t=>{
  const f=fixture(t,exactStart());
  assert.equal(f.checkpoint(5000,22000).positionMs,25000);
  assert.equal(f.checkpointReads(),0);
  assert.equal(f.checkpoint(7000,24000).positionMs,27000);
  assert.equal(f.checkpoint(30000,107000).positionMs,50000);
  assert.equal(f.checkpoint(60000,137000).positionMs,140000);
  assert.equal(f.checkpointReads(),3);
});
