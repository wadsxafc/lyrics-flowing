'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {PlayerService}=require('../backend/player');
const {parseKrc,parseLrc}=require('../backend/lyrics');
const {activeIndex,snapshotPosition}=require('../src/lyric-layout');

function player(t) {
  const epoch=30_000_000,duration=60_000;
  let now=epoch,seq=0,fetches=0;
  t.mock.method(globalThis,'setImmediate',fn=>fn());
  t.mock.method(Date,'now',()=>now);
  const p=new PlayerService();
  p._loadLyricsAndArt=()=>{fetches++};
  p.iniReader.read=()=>null;
  function smtc(ms,pos,stamp=ms,other={}) {
    now=epoch+ms;
    p._onBridgeState({sourceAppId:'KGMusic.exe',title:'Loop fixture',artist:'Fixture',
      status:'playing',positionMs:pos,durationMs:duration,bridgeSequence:++seq,
      timelineUpdatedAt:epoch+stamp,...other});
    return p.getPlayerState();
  }
  function ocr(ms,pos,seen=ms-20,other={}) {
    now=epoch+ms;
    const at=epoch+seen;
    p._applyUiSample({ok:true,positionMs:pos,durationMs:duration,observedAt:at,
      captureStartAt:at-9,captureEndAt:at+9,...other});
    return p.getPlayerState();
  }
  return {p,epoch,duration,smtc,ocr,setTime:ms=>{now=epoch+ms},fetches:()=>fetches};
}
test('repeat at same title: two compatible head captures defeat fresh but frozen SMTC tail',t=>{
  const f=player(t);const before=f.smtc(0,59_500);
  f.smtc(600,60_000);
  assert.equal(f.ocr(650,0).positionRevision,before.positionRevision);
  // Each fresh tail packet used to erase the first OCR phase sample.
  f.smtc(925,60_000);
  const replay=f.ocr(1070,0);
  assert.equal(replay.positionRevision,before.positionRevision+1);
  assert.equal(replay.restartPositionRevision,replay.positionRevision);
  assert.ok(replay.positionMs<1200,JSON.stringify(replay));
  assert.equal(replay.songKey,before.songKey);
  assert.equal(replay.trackRevision,before.trackRevision);
  assert.equal(f.fetches(),1);
  const frozenAgain=f.smtc(1120,59_990);
  assert.equal(frozenAgain.positionRevision,replay.positionRevision);
  assert.ok(frozenAgain.positionMs<1500);
  // An in-flight previous-pass UI sample must not undo the restart.
  assert.equal(f.ocr(1170,59_000,905).positionRevision,replay.positionRevision);
  assert.ok(f.ocr(1550,1000).positionMs<2300);
});
test('repeat fence retains exact manual seeks, paused scrubs, and new song identity',t=>{
  const f=player(t);const prev=f.smtc(0,52_000);
  const manual=f.smtc(300,9600);
  assert.equal(manual.positionMs,9600);
  assert.equal(manual.positionRevision,prev.positionRevision+1);
  assert.equal(manual.restartPositionRevision,null);
  const paused=f.smtc(550,59_700,550,{status:'paused'});
  assert.equal(f.ocr(700,0).positionRevision,paused.positionRevision);
  const pausedSeek=f.smtc(950,0,950,{status:'paused'});
  assert.equal(pausedSeek.positionMs,0);
  const next=f.smtc(1300,0,1300,{title:'Another fixture'});
  assert.notEqual(next.songKey,pausedSeek.songKey);
  assert.notEqual(next.trackRevision,pausedSeek.trackRevision);
});
test('repeat evidence requires verified matching duration and two independent compatible frames',t=>{
  const f=player(t);const before=f.smtc(0,59_900);
  f.ocr(330,0,310,{durationMs:42_000});
  f.ocr(690,0,670,{durationMs:42_000});
  assert.equal(f.p.getPlayerState().positionRevision,before.positionRevision);
  f.ocr(1060,0,1040);
  f.ocr(1260,0,1040); // duplicate pixels must not corroborate
  assert.equal(f.p.getPlayerState().positionRevision,before.positionRevision);
  const replay=f.ocr(1470,1000,1450);
  assert.equal(replay.positionRevision,before.positionRevision+1);
});
test('authoritative stamped wrap and another cycle each increment position revision once',t=>{
  const f=player(t);const before=f.smtc(0,59_700);
  const wrap=f.smtc(420,80,400);
  assert.equal(wrap.positionMs,100);
  assert.equal(wrap.positionRevision,before.positionRevision+1);
  assert.equal(f.smtc(820,59_700,300).positionRevision,wrap.positionRevision);
  assert.equal(f.smtc(1190,870,1190).positionRevision,wrap.positionRevision);
  f.smtc(60000,59_700);
  const next=f.smtc(60420,80,60400);
  assert.equal(next.positionRevision,wrap.positionRevision+1);
  assert.equal(next.trackRevision,wrap.trackRevision);
  assert.equal(f.fetches(),1);
});

test('loop timeline naturally selects the opening line in both LRC and KRC',t=>{
  const f=player(t); const end=f.smtc(0,59_700);
  const head=f.smtc(450,20,440);
  assert.equal(head.restartPositionRevision,head.positionRevision);
  const plain=parseLrc('[00:00.00]Opening line\n[00:16.00]Mid song\n[00:58.00]Last phrase');
  const timed=parseKrc('[0,8000]<0,2000,0>Opening<2000,2000,0> line\n[16000,1000]<0,1000,0>Middle\n[58000,1700]<0,1700,0>Last phrase');
  for(const p of [plain,timed]){
    const lines=p.lines || p;
    assert.equal(activeIndex(lines,snapshotPosition(end,end.positionSampledAt)),2);
    assert.equal(activeIndex(lines,snapshotPosition(head,head.positionSampledAt)),0);
  }
});

function verifiedLane(f) {
  const {p,epoch}=f;
  p.uiRun='fixture-run';
  let generation=0;
  return function observe(ms,positionMs,surface,uiEpoch=7,run='fixture-run') {
    const observedAt=epoch+ms-20;
    const sample={stage:'fast',recognizer:'digits-roi',ok:true,observedAt,positionMs,durationMs:60_000,
      uiRun:run,uiEpoch,uiSurface:surface,generation:++generation,captureStartAt:observedAt-9,
      captureEndAt:observedAt+9};
    const verifier={...sample,stage:'verify',recognizer:'windows-roi',verifiedClock:true};
    const original=Date.now;
    // Date is already a fixture-controlled mock. Move it to the synthetic receipt
    // without applying a third sample or forcing an SMTC transition.
    f.setTime(ms);
    p._receiveFastStages(sample,verifier,original());
    return p.getPlayerState();
  };
}

test('fast verified repeat evidence never pairs two OCR surfaces or bridge epochs',t=>{
  const f=player(t); const before=f.smtc(0,60_000,0,{uiEpoch:7});
  const verified=verifiedLane(f);
  assert.equal(verified(540,0,3).positionRevision,before.positionRevision);
  assert.equal(verified(925,0,4).positionRevision,before.positionRevision);
  f.smtc(1060,60_000,1060,{uiEpoch:8});
  assert.equal(verified(1320,0,4,8).positionRevision,before.positionRevision);
  const confirmed=verified(1650,0,4,8);
  assert.equal(confirmed.positionRevision,before.positionRevision+1);
  assert.equal(confirmed.restartPositionRevision,confirmed.positionRevision);
});

test('intervening explicit seek invalidates a pending first OCR head',t=>{
  const f=player(t); const before=f.smtc(0,59_500,0,{uiEpoch:7});
  const verified=verifiedLane(f);
  assert.equal(verified(520,0,3).positionRevision,before.positionRevision);
  const manual1=f.smtc(650,30000,650,{uiEpoch:7});
  const manual2=f.smtc(750,59500,750,{uiEpoch:7});
  assert.equal(manual2.positionRevision,manual1.positionRevision+1);
  const after=verified(895,0,3);
  assert.equal(after.positionRevision,manual2.positionRevision);
  assert.ok(after.positionMs>59000);
  const confirmed=verified(1220,0,3);
  assert.equal(confirmed.positionRevision,manual2.positionRevision+1);
});

test('matching tail echo is bounded and genuine new exact tail seek wins immediately',t=>{
  const f=player(t);const before=f.smtc(0,59500);
  f.ocr(520,0);
  // Reposted same tail during proof cannot reset the monotonic position revision.
  const echoDuringProof=f.smtc(630,59512);
  assert.equal(echoDuringProof.positionRevision,before.positionRevision);
  const wrap=f.ocr(940,0);
  assert.equal(wrap.positionRevision,before.positionRevision+1);
  const echo=f.smtc(1000,59510);
  assert.equal(echo.positionRevision,wrap.positionRevision);
  assert.ok(echo.positionMs<1200);
  const explicitTail=f.smtc(1090,58900);
  assert.equal(explicitTail.positionMs,58900);
  assert.equal(explicitTail.positionRevision,wrap.positionRevision+1);
});

test('near-identical precise tail is again allowed after the brief echo window',t=>{
  const f=player(t);
  f.smtc(0,59_500);
  f.ocr(520,0);
  const wrap=f.ocr(940,0);
  assert.equal(wrap.restartPositionRevision,wrap.positionRevision);
  const late=f.smtc(1840,59_510);
  assert.equal(late.positionMs,59_510);
  assert.equal(late.positionRevision,wrap.positionRevision+1);
});
