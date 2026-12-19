'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { UiTimeSync, PlayerService } = require('../backend/player');
const { snapshotPosition } = require('../src/lyric-layout');
const { parseKrc, parseLrc } = require('../backend/lyrics');

const steps = [0, 802, 1606, 2405, 3208, 4003, 4800, 5598, 6402, 7203, 8011, 8801, 9597, 10404];
const sample = (playhead, at, ms = 10) => ({
  ok: true, positionMs: Math.floor(playhead / 1000) * 1000, durationMs: 180000,
  observedAt: at, captureStartAt: at - ms, captureEndAt: at + ms,
});

function trace(initialPhase, seek = 0, glitch = 0, transport = 200) {
  const epoch = 10_000_000;
  const sync = new UiTimeSync();
  let phase = 0;
  return steps.map((dt, index) => {
    const actual = initialPhase + dt + (index >= 7 ? seek : 0);
    const at = epoch + dt;
    const now = at + transport;
    const clockPosition = phase + now - epoch;
    const outcome = sync.observe(sample(actual + (index === 7 ? glitch : 0), at), {
      now, playing: true, clockPosition, knownDurationMs: 180000,
    });
    const result = Number.isFinite(outcome?.positionMs) ? outcome.positionMs : clockPosition;
    phase = result - now + epoch;
    return {
      signedError: result - actual - transport,
      correction: Math.abs(result - clockPosition),
    };
  });
}

test('fresh acquisition-time intervals bound a running whole-second OCR clock more tightly', () => {
  const errors = [];
  for (let phase = 32000; phase < 33000; phase += 10) {
    const events = trace(phase);
    errors.push(Math.abs(events[6].signedError));
  }
  assert.ok(Math.max(...errors) < 250);
  errors.sort((a, b) => a - b);
  assert.ok(errors[94] < 220);
});

test('moving OCR uses the capture time, not recognition/IPC latency', () => {
  for (const phase of [32200, 32530, 32870]) {
    const a = trace(phase, 2000, 0, 35);
    const b = trace(phase, 2000, 0, 1100);
    assert.deepEqual(a, b);
    assert.ok(Math.abs(a[8].signedError) < 425);
  }
});

test('short forward/backward jumps converge without replaying an old phase window', () => {
  for (const jump of [-1000, 1000]) {
    for (let phase = 32000; phase < 33000; phase += 10) {
      const events = trace(phase, jump);
      assert.ok(Math.abs(events[13].signedError) < 425, JSON.stringify({jump,phase,result:events[13]}));
    }
  }
});

test('a single mistaken seconds or minutes reading cannot snap the lyric clock', () => {
  for (const glitch of [-60000, 1000, 60000]) {
    for (let phase = 82000; phase < 83000; phase += 10) {
      const events = trace(phase, 0, glitch);
      assert.ok(events.slice(6).every(event => event.correction <= 280), JSON.stringify({phase,glitch,events}));
    }
  }
});

test('paused OCR needs the same visible second twice, never extrapolates or invents a finer value', () => {
  const sync = new UiTimeSync();
  const t = 9_000_000;
  const observed = (pos, at, elapsed = 350) =>
    sync.observe(sample(pos, at), {
      now: at + elapsed, playing: false, clockPosition: 0, knownDurationMs: 180000,
    });
  assert.equal(observed(12000,t),null);
  assert.equal(observed(13000,t+800),null);
  assert.equal(observed(13000,t+1600,1100).positionMs,13500);
});

test('renderer projects only valid playing snapshots in transit, never a paused or wildly stale value', () => {
  const t=12_000_000;
  const stamp={positionSampledAt:t,positionMs:12000,status:'playing',durationMs:20000};
  assert.equal(snapshotPosition(stamp,t+175),12175);
  assert.equal(snapshotPosition(stamp,t-400),12000);
  assert.equal(snapshotPosition(stamp,t+17500),12000);
  assert.equal(snapshotPosition({...stamp,durationMs:12065},t+175),12065);
  assert.equal(snapshotPosition({...stamp,status:'paused'},t+175),12000);
  assert.equal(snapshotPosition({positionMs:12000,status:'playing'},t+175),12000);
  assert.equal(new PlayerService().getPlayerState(t).positionSampledAt,t);
});

test('LRC and KRC accept signed offsets including value whitespace, without changing their meaning', () => {
  for(const [raw,expected] of [['500',3500],['+500',3500],[' -500 ',2500],[' +500 ',3500]]) {
    const tag=' [offset: '+raw+']';
    assert.equal(parseLrc(tag+'\n[00:03.00]A little lamp').lines[0].start,expected);
    const krc=parseKrc(tag+'\n[3000,950]<0,950,0>Here is a little lamp');
    assert.equal(krc.lines[0].start,expected);
    assert.equal(krc.lines[0].words[0].start,expected);
  }
});
