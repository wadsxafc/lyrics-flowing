'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PlaybackClock, PlayerService, UiTimeSync } = require('../backend/player');
const { parseKrc } = require('../backend/lyrics');
const { snapshotPosition } = require('../src/lyric-layout');

test('a new playback rate changes the slope, not the current playback position', () => {
  const clock=new PlaybackClock(1000);
  clock.reset(20000,1000,true);
  assert.equal(clock.positionAt(2000),21000);
  assert.equal(clock.setRate(1.5,2000),true);
  assert.equal(clock.positionAt(2000),21000);
  assert.equal(clock.positionAt(3000),22500);
  clock.setPlaying(false,3000);
  clock.setRate(0.5,5000);
  assert.equal(clock.positionAt(9000),22500);
  clock.setPlaying(true,9000);
  assert.equal(clock.positionAt(10000),23000);
  for(const bad of [null,undefined,NaN,0,-1,'1.25',16]){
    assert.equal(clock.setRate(bad,10000),false);
  }
  clock.reset(0,11000,true); // no known rate in a new track, so never inherit 0.5
  assert.equal(clock.positionAt(12000),1000);
});

test('SMTC projection uses its reported rate, includes transit and keeps pause exactly still', t => {
  let now=1000000;
  t.mock.method(Date,'now',()=>now);
  const s=new PlayerService();s.iniReader.read=()=>null;s._loadLyricsAndArt=()=>{};
  const bridge=(more)=>s._onBridgeState({title:'屋檐',artist:'一颗米',album:'冷白',
    status:'playing',positionMs:18000,durationMs:238000,timelineUpdatedAt:now-250,...more});
  bridge({playbackRate:1.5});
  assert.equal(s.getPlayerState().positionMs,18375);
  now+=1000;
  assert.equal(s.getPlayerState().positionMs,19875);
  bridge({playbackRate:1.5,status:'paused',positionMs:19872,timelineUpdatedAt:now});
  now+=400;
  assert.equal(s.getPlayerState().positionMs,19872);
  bridge({status:'playing',playbackRate:null,positionMs:19872,timelineUpdatedAt:now});
  assert.equal(s.getPlayerState().playbackRate,1.5);
  const packet=s.getPlayerState();
  assert.equal(snapshotPosition(packet,now+240),20232);
  now+=500;
  bridge({title:'折返',positionMs:0,durationMs:0,timelineUpdatedAt:null,playbackRate:null});
  assert.equal(s.getPlayerState().playbackRate,1);
  now+=1000;
  assert.equal(s.getPlayerState().positionMs,1000);
});

test('OCR position intervals follow a declared rate and recovery from a seek at that speed', () => {
  const reset=10_000_000;
  const rate=1.5;
  const phase=51287;
  let anchor=0;
  const s=new UiTimeSync();
  const capture=[240,1032,1830,2621,3430,4230,5047,5830,6636,7430,8225];
  const err=[];
  for(const [i,elapsed] of capture.entries()){
    const observedAt=reset+elapsed,now=observedAt+190;
    const projected=(now-reset)*rate+anchor;
    const truePos=phase+elapsed*rate+(i>=6?7400:0);
    const result=s.observe({ok:true,positionMs:1000*Math.floor(truePos/1000),
      durationMs:238000,observedAt,captureStartAt:observedAt-10,captureEndAt:observedAt+10},
      {now,playing:true,playbackRate:rate,clockPosition:projected,knownDurationMs:238000});
    if(result?.positionMs!==undefined) anchor=result.positionMs-(now-reset)*rate;
    err.push(Math.abs(anchor-phase-(i>=6?7400:0)));
  }
  assert.ok(err[5]<400,JSON.stringify(err));
  assert.ok(err[7]<450,JSON.stringify(err));
  assert.ok(err.at(-1)<350,JSON.stringify(err));
});

test('KRC treats a trailing offset exactly like a leading offset',()=>{
  const rows='[1000,1600]<0,240,0>灯<240,340,0>下\n[3000,800]<0,800,0>夜';
  for(const raw of ['[offset:+500]\n'+rows,rows+'\n[offset:+500]']){
    const parsed=parseKrc(raw);
    assert.deepEqual(parsed.lines.map(l=>l.start),[1500,3500]);
    assert.deepEqual(parsed.lines[0].words.map(w=>w.start),[1500,1740]);
  }
});

test('a negative KRC offset removes wholly expired lines without inventing new time at zero',()=>{
  const krc=[
    '[0,50]<0,50,0>过了',
    '[100,350]<0,30,0>前<140,20,0>快<185,70,0>慢',
    '[offset:-220]',
  ].join('\n');
  const {lines}=parseKrc(krc);
  assert.equal(lines.length,1);
  assert.equal(lines[0].start,0);
  assert.equal(lines[0].end,230);
  assert.deepEqual(lines[0].words.map(w=>[w.start,w.end]),[[-120,-90],[20,40],[65,135]]);
});

test('recent SMTC wins; an expired anchor does not mask two fresh OCR readings; new SMTC takes over again', t=>{
  let now=1000000;
  t.mock.method(Date,'now',()=>now);
  const s=new PlayerService();s.iniReader.read=()=>null;s._loadLyricsAndArt=()=>{};
  const first=now;
  const bridge=(more)=>s._onBridgeState({title:'屋檐',artist:'一颗米',album:'冷白',status:'playing',
    positionMs:10000,durationMs:238000,timelineUpdatedAt:first,playbackRate:1,...more});
  const ocr=pos=>s._applyUiSample({ok:true,observedAt:now-100,captureStartAt:now-108,captureEndAt:now-92,
    positionMs:pos,durationMs:238000});
  bridge();
  now=first+1300; ocr(90000);
  now=first+2500; ocr(91000);
  assert.equal(s.getPlayerState().clockSource,'smtc');
  assert.equal(s.getPlayerState().positionMs,12500);
  now=first+6400; bridge(); // this is the original anchor again, not evidence of a fresh position
  assert.equal(s.getPlayerState().clockSource,'estimate');
  ocr(34000);
  assert.equal(s.getPlayerState().positionMs,16400);
  now+=800; ocr(35000);
  assert.equal(s.getPlayerState().clockSource,'ocr');
  assert.ok(Math.abs(s.getPlayerState().positionMs-35600)<500);
  now+=300; bridge({positionMs:55000,timelineUpdatedAt:now-100});
  assert.equal(s.getPlayerState().clockSource,'smtc');
  assert.equal(s.getPlayerState().positionMs,55100);
  // Cached old OCR must not roll back the late authoritative anchor.
  now+=200; ocr(35000);
  assert.equal(s.getPlayerState().positionMs,55300);
});

test('an exact pause at 7.950s stays on its line when OCR can only say 0:07',t=>{
  let now=8_000_000;
  t.mock.method(Date,'now',()=>now);
  const s=new PlayerService(), first=now;
  s.iniReader.read=()=>null; s._loadLyricsAndArt=()=>{};
  s._onBridgeState({title:'风铃',artist:'雨点',status:'paused',positionMs:7950,durationMs:238000,timelineUpdatedAt:first});
  const revision=s.getPlayerState().positionRevision;
  now=first+100;
  s._onBridgeState({title:'风铃',artist:'雨点',status:'paused',positionMs:0,durationMs:0,timelineUpdatedAt:null});
  const ocr=()=>s._applyUiSample({ok:true,positionMs:7000,durationMs:238000,
    observedAt:now-100,captureStartAt:now-108,captureEndAt:now-92});
  now+=800;ocr();
  now+=800;ocr();
  assert.equal(s.getPlayerState().positionMs,7950);
  assert.equal(s.getPlayerState().positionRevision,revision);
});

test('a current moving position in both OCR intervals is already viable; do not move to their middle',()=>{
  const s=new UiTimeSync(), at=8_000_000;
  const read=(positionMs,observedAt,clockPosition)=>s.observe({
    ok:true,positionMs,observedAt,captureStartAt:observedAt-10,captureEndAt:observedAt+10,durationMs:238000,
  },{now:observedAt+200,playing:true,clockPosition,knownDurationMs:238000});
  assert.equal(read(8000,at,8250),null);
  assert.equal(read(9000,at+1000,9250).positionMs,9250);
});
