'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PlayerService, IniCheckpointSync, iniTitleMatchesSong } = require('../backend/player');
const lyrics = require('../backend/lyrics');
const { activeIndex } = require('../src/lyric-layout');

function timeline(t, {stubLoads = true} = {}) {
  let now = 10_000_000;
  let seq = 0;
  let checkpoint = null;
  t.mock.method(Date, 'now', () => now);
  const player = new PlayerService();
  player.iniReader.read = () => checkpoint;
  if (stubLoads) player._loadLyricsAndArt = () => {};
  function bridge(overrides) {
    player._onBridgeState({
      type: 'state', sourceAppId: 'KGMusic.exe', title: 'Bus', artist: 'Ada', album: 'Studio',
      status: 'playing', durationMs: 0, positionMs: 0, timelineUpdatedAt: null,
      bridgeSequence: ++seq, ...overrides,
    });
  }
  return {
    player, bridge, at: () => now, advance: ms => { now += ms; },
    pos: () => player.getPlayerState().positionMs,
    ocr: (positionMs, stamp = now, durationMs = 180000) =>
      player._applyUiSample({ok:true, positionMs, observedAt:stamp, durationMs}),
    ini: (title, position, stamp = now) => {
      checkpoint = {title, position, mtimeMs:stamp};
      player._tryApplyIni();
    },
  };
}

test('SMTC: accept forward/backward seeks immediately, including while paused; do not revive old anchors', t => {
  const f = timeline(t), t0 = f.at();
  const smtc = (positionMs, updated, status = 'playing') =>
    f.bridge({ durationMs: 180000, positionMs, status, timelineUpdatedAt: updated });
  smtc(16000, t0 - 400);
  assert.equal(f.pos(),16400);
  f.advance(16000);
  smtc(16000, t0 - 400); // stale metadata/cover packet at >15s must not reset the clock
  assert.equal(f.pos(),32400);
  smtc(70000, f.at() - 200);
  assert.equal(f.pos(),70200);
  f.advance(400);
  smtc(7250, f.at() - 50);
  assert.equal(f.pos(),7300);
  f.advance(250);
  smtc(70000, f.at() - 1000); // out-of-order old anchor even with a new bridge packet
  assert.equal(f.pos(),7550);
  smtc(4250, f.at() - 100, 'paused');
  assert.equal(f.pos(),4250);
  f.advance(5000);
  assert.equal(f.pos(),4250);
  smtc(60250, f.at(), 'paused');
  assert.equal(f.pos(),60250);
  f.advance(250);
  smtc(60250, f.at() - 250, 'playing'); // same paused anchor; no catch-up for time spent paused
  assert.equal(f.pos(),60250);
  f.advance(250);
  assert.equal(f.pos(),60500);
  assert.ok(f.player.getPlayerState().positionRevision >= 5);
});

test('OCR: two plausible reads correct 1–2 second skips in both directions; rounding does not retrigger', t => {
  const f = timeline(t);
  f.bridge({durationMs:180000,positionMs:0}); // metadata duration only; no position is available via SMTC
  assert.equal(f.player.timelineReliable,false);
  f.advance(1000); f.ocr(1000);
  f.advance(1000); f.ocr(2000);
  assert.equal(f.pos(),2500);
  const rev=f.player.positionRevision;
  f.advance(1000); f.ocr(4000, f.at()-500);
  assert.equal(f.pos(),3500,'do not jump on one reading');
  f.advance(1000); f.ocr(5000, f.at()-500);
  assert.equal(f.pos(),6000);
  assert.equal(f.player.positionRevision,rev+1);
  f.advance(1000); f.ocr(5000);
  assert.equal(f.pos(),7000);
  f.advance(1000); f.ocr(6000);
  assert.equal(f.pos(),6500);
  assert.equal(f.player.positionRevision,rev+2);
  f.advance(800); f.ocr(7000);
  f.advance(800); f.ocr(8000);
  f.advance(800); f.ocr(8000);
  assert.equal(f.player.positionRevision,rev+2);
});

test('OCR: ignore an old sample across pause and reject a lone digit glitch; paused seeks stay frozen', t => {
  const f=timeline(t);
  f.bridge();
  f.advance(1000); f.ocr(1000);
  f.advance(1000); f.ocr(2000);
  f.advance(500); const before=f.at(); f.bridge({status:'paused'});
  f.advance(400); f.ocr(84000,before-100);
  assert.equal(f.player.uiSync.candidate,null);
  f.ocr(84000);
  f.advance(900); f.ocr(2000); // only one bad fresh sample
  assert.equal(f.pos(),3000);
  f.advance(900); f.ocr(12000);
  f.advance(850); f.ocr(12000);
  assert.equal(f.pos(),12500);
  f.advance(2000);
  assert.equal(f.pos(),12500);
  f.advance(500); f.ocr(1000);
  f.advance(800); f.ocr(1000);
  assert.equal(f.pos(),1500);
});

test('fresh OCR prevents low-grade checkpoints from teleporting lyrics, and old files stay rejected when OCR disappears', t => {
  const f=timeline(t);
  f.bridge();
  f.advance(1000); f.ocr(1000);
  f.advance(1000); f.ocr(2000);
  f.advance(800); f.ini('Ada - Bus',81000);
  assert.equal(f.pos(),3300);
  f.advance(1200); f.ocr(4000);
  f.advance(6000);
  f.player._tryApplyIni();
  assert.equal(f.pos(),10500);
  // Without live OCR we still need two very large, different checkpoints.
  f.ini('Ada - Bus',90000);
  assert.equal(f.pos(),10500);
});

test('a paused fallback confirmation never adds the previously learned live lead', () => {
  const sync=new IniCheckpointSync();
  sync.observe('a',0,4000);
  assert.equal(sync.leadMs,4000);
  assert.equal(sync.observe('a',61000,12000,false).sync,false);
  assert.equal(sync.observe('a',62000,12000,false).position,62000);
});

test('a checkpoint matches a complete title, optionally with its performer', () => {
  const track={title:'Bus',artist:'Ada'};
  assert.equal(iniTitleMatchesSong('Ada - Bus',track),true);
  assert.equal(iniTitleMatchesSong('Ada、Guest - Bus',track),true);
  assert.equal(iniTitleMatchesSong('Bus',track),true);
  assert.equal(iniTitleMatchesSong('Ada - Bus Tour',track),false);
  assert.equal(iniTitleMatchesSong('Ada - Night Bus',track),false);
  assert.equal(iniTitleMatchesSong('Different Artist - Bus',track),false);
  assert.equal(iniTitleMatchesSong('Ada - Bus - Part Two',{...track,title:'Bus - Part Two'}),true);
});

test('rapid A→B→C: do not transfer the previous duration, old SMTC anchors, old records or old OCR; late metadata is not a new song', t => {
  const f=timeline(t);
  const old=f.at();
  f.bridge({title:'Night Bus',durationMs:7000,positionMs:5000,timelineUpdatedAt:old});
  assert.equal(f.player.getPlayerState().durationMs,7000);
  const revA=f.player.trackRevision;
  f.advance(200);
  f.bridge({title:'Bus',durationMs:7000,positionMs:5000,timelineUpdatedAt:old});
  assert.equal(f.pos(),0);
  assert.equal(f.player.getPlayerState().durationMs,0);
  // File was re-written recently but still contains the former track.
  f.ini('Ada - Night Bus',82400);
  assert.equal(f.pos(),0);
  f.advance(200);
  f.bridge({title:'The Window',artist:'',album:''});
  const revC=f.player.trackRevision;
  assert.equal(revC,revA+2);
  assert.equal(f.player.getLyricsState().trackRevision,revC);
  f.bridge({title:'Night Bus',bridgeSequence:1}); // late packet on the wire
  assert.equal(f.player.getPlayerState().title,'The Window');
  f.advance(3050);
  f.ocr(67000,f.at()-100); // captured before the window clock's transition window ended
  assert.equal(f.player.uiSync.initialCandidate,null);
  f.advance(17000);
  assert.equal(f.pos(),20050,'previous 7s song must not cap the new clock');
  f.bridge({title:'The Window',artist:'Bea',album:'B-Sides'});
  assert.equal(f.player.trackRevision,revC);
  assert.equal(f.pos(),20050);
  f.ocr(43000);
  f.advance(1000); f.ocr(44000);
  assert.equal(f.pos(),44500);
});

test('replaying A: a late earlier request cannot overwrite the new A lyrics or its cache', async t => {
  const f=timeline(t,{stubLoads:false});
  t.mock.method(lyrics,'searchKugouSong',async()=>({best:null}));
  const requests = [];
  t.mock.method(lyrics,'fetchLyrics',args=>new Promise(resolve=>requests.push({resolve,...args})));
  const saved=new Map();
  f.player.cache.get=track=>saved.get(track.songKey);
  f.player.cache.set=(track,record)=>saved.set(track.songKey,record);
  const wait=()=>new Promise(resolve=>setImmediate(resolve));
  const response=text=>({format:'lrc',source:'test',lines:[{start:0,end:1000,text}]});
  f.bridge({title:'A winter light'});
  await wait();
  f.advance(500); f.bridge({title:'The Empty Kite'});
  await wait();
  f.advance(500); f.bridge({title:'A winter light'});
  await wait();
  assert.equal(requests.length,3);
  requests[2].resolve(response('correct new request'));
  await wait();
  requests[0].resolve(response('old aborted request'));
  requests[1].resolve(response('different track'));
  await wait();
  const state=f.player.getLyricsState(), entry=saved.get(state.songKey);
  assert.equal(state.lines[0].text,'correct new request');
  assert.equal(entry.result.lines[0].text,'correct new request');
  assert.equal(saved.size,1);
});

test('LRC file offset is applied once at parse time and not accumulated by seek', () => {
  const {lines}=lyrics.parseLrc('[offset:500]\n[00:01.00]One little cloud\n[00:05.00]A second little cloud\n[00:20.00]A third little cloud');
  const play=[1490, 1500, 6100, 1490, 20500, 6100, 5490, 5500];
  assert.deepEqual(play.map(pos=>activeIndex(lines,pos)),[-1,0,1,-1,2,1,0,1]);
  assert.deepEqual(lines.map(line=>line.start),[1500,5500,20500]);
});
