'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const {PlayerService} = require('../backend/player');

function setup(t, status='paused', options={}) {
  let now = 1_000_000;
  t.mock.method(Date,'now',()=>now);
  const cacheDir=fs.mkdtempSync(path.join(os.tmpdir(),'fici-fast-verify-test-'));
  const s=new PlayerService({cacheDir});
  s._loadLyricsAndArt=()=>{};
  s.iniReader.read=()=>null;
  s.uiRun='fixture-run';
  s.started=true; // no timers or external processes
  const data={type:'state',sourceAppId:'KuGou-fixture',title:'Lighthouse',status,
    uiEpoch:11,positionMs:0,durationMs:0,timelineUpdatedAt:null};
  s._onBridgeState(data);
  s.clock.reset(10000,now,status==='playing');
  s.actualDurationMs=options.duration===undefined?180000:options.duration;
  if(s.actualDurationMs) s.clock.setDuration(181000);
  now+=850;
  let seq=0;
  const got=[];
  s.on('player',state=>got.push(state));
  const fast=(positionMs, extra={})=>({ok:true, stage:'fast',uiRun:s.uiRun,uiEpoch:s.smct.uiEpoch,
    generation:++seq, durationMs:180000,positionMs,recognizer:'digits-roi',
    observedAt:now-22,captureStartAt:now-26,captureEndAt:now-18,...extra});
  const reply=(a,positionMs=a.positionMs,extra={})=>({...a, stage:'verify',positionMs,
    recognizer:'windows-roi',verifiedClock:true,...extra});
  let fastLane=null, verifyLane=null;
  const publishFast=p=>{fastLane=p;};
  const publishVerify=p=>{verifyLane=p;};
  function run() {
    const first=fastLane, second=verifyLane;
    fastLane=verifyLane=null;
    s._receiveFastStages(first,second,now);
  }
  t.after(()=>{s.stop(); fs.rmSync(cacheDir,{recursive:true,force:true});});
  return {s,fast,reply,publishFast,publishVerify,got,run,put: p=>{publishFast(p);run();},
    check:(a,p,extra)=>{publishVerify(reply(a,p,extra));run();},
    now:()=>now, step:(ms=200)=>{now+=ms;}, bridge:more=>s._onBridgeState({...data,...more})};
}

test('ordinary recognized digits update continuity health without moving the clock or requesting a new paint', t=>{
  const f=setup(t,'playing');
  const frame=f.fast(10000,{stage:'normal'});
  f.put(frame);
  assert.equal(f.s.uiSync.lastGoodAt,frame.observedAt);
  assert.equal(f.s.clock.positionAt(),10850);
  f.step(800);
  f.put(f.fast(11000,{stage:'normal'}));
  assert.equal(f.s.clock.positionAt(),11650);
  f.step(800);
  f.put(f.fast(12000)); // even a mislabelled fast packet fits the expected bucket
  assert.equal(f.s.clock.positionAt(),12450);
  assert.equal(f.got.length,0);
  assert.equal(f.s.uiPendingFast,null);
});

test('a confirmed template seeks provisionally, then same-frame major OCR correction emits once', t=>{
  const f=setup(t);
  const a=f.fast(71000);
  f.put(a);
  assert.deepEqual(f.got.map(p=>[p.positionMs,p.clockProvisional]),[[71500,true]]);
  f.step();
  f.check(a,61000); // one wrong tens digit
  f.run(); // repeated read is not a duplicate correction
  assert.deepEqual(f.got.map(p=>[p.positionMs,p.clockProvisional]),[[71500,true],[61500,false]]);
  assert.equal(f.s.uiSync.lastGoodAt,a.observedAt);
});

test('adjacent whole-second buckets or exact verification cannot bounce a paused clock', t=>{
  const f=setup(t);
  const a=f.fast(65000);
  f.put(a); f.step(300); f.check(a,64000);
  assert.equal(f.s.clock.positionAt(),65500);
  assert.equal(f.s.getPlayerState().clockProvisional,false);
  assert.equal(f.got.length,1);
});

test('two messages available together coalesce: one verified line, zero speculative announcements', t=>{
  const f=setup(t);
  const a=f.fast(100000);
  f.publishFast(a);f.publishVerify(f.reply(a,60000));f.run();
  assert.deepEqual(f.got.map(p=>[p.positionMs,p.clockProvisional]),[[60500,false]]);
});

test('false speculation contradicted before consumption never changes an already-correct clock', t=>{
  const f=setup(t);
  const a=f.fast(100000);
  f.publishFast(a);f.publishVerify(f.reply(a,10000));f.run();
  assert.deepEqual(f.got,[]);
  assert.equal(f.s.clock.positionAt(),10000);
});

test('playing correction accounts for elapsed time at the same rate, not the old captured second', t=>{
  const f=setup(t,'playing');
  const a=f.fast(45000);
  f.put(a);
  assert.equal(f.s.clock.positionAt(),45522);
  f.step(360);
  f.check(a,51000);
  assert.equal(f.s.clock.positionAt(),51882);
});

test('rapid second scrub wins and a late reply for the first cannot rewind', t=>{
  const f=setup(t);
  const a=f.fast(71000);
  f.put(a); f.step(180);
  const b=f.fast(25000);
  f.publishFast(b); f.publishVerify(f.reply(a,69000)); f.run();
  assert.deepEqual(f.got.map(p=>p.positionMs),[71500,25500]);
  f.step(150);
  f.check(b,25000);
  assert.equal(f.s.clock.positionAt(),25500);
  assert.equal(f.got.length,2);
});

test('a trusted SMTC anchor outranks new template and any later stale reply', t=>{
  const f=setup(t,'playing');
  const a=f.fast(50000);
  f.put(a);
  f.step(150);
  f.bridge({uiEpoch:11,status:'playing',timelineUpdatedAt:f.now(),durationMs:180000,positionMs:25000});
  assert.equal(f.s.getPlayerState().clockSource,'smtc');
  f.check(a,49000);
  assert.equal(f.s.getPlayerState().positionMs,25000);
  f.step();
  const b=f.fast(99000);
  f.put(b);
  assert.equal(f.s.getPlayerState().positionMs,25200);
  assert.equal(f.s.getPlayerState().clockSource,'smtc');
});

test('late verification cannot cross pause, track change, expiry or a different window snapshot', t=>{
  for (const change of ['pause','track','expiry','window']) {
    // Names are printed together; assertions indicate which branch failed.
    const f=setup(t,'playing');
    const a=f.fast(65000);
    f.put(a);f.step();
    if(change==='pause') f.bridge({status:'paused',uiEpoch:12});
    if(change==='track') f.bridge({title:'New record',uiEpoch:12});
    if(change==='expiry') f.step(2000);
    const expected=f.s.clock.positionAt();
    f.check(a,77000,change==='window'?{captureEndAt:a.captureEndAt+1}:{});
    assert.equal(f.s.clock.positionAt(),expected,change);
    if(change==='window') assert.ok(f.s.uiPendingFast,'foreign frame may not consume the valid pending transaction');
    t.mock.restoreAll();
  }
});

test('ambiguous, expired, unknown-duration, wrong-session and inaccessible frames never speculate', t=>{
  const f=setup(t,'paused',{duration:0});
  f.put(f.fast(100000));
  assert.equal(f.got.length,0);
  f.s.actualDurationMs=180000;
  for(const extra of [{positionMs:100003},{uiEpoch:99},{uiRun:'other'},
      {durationMs:181999},{recognizer:'windows-roi'},{ok:false},
      {observedAt:f.now()-8000},{captureStartAt:f.now()-1000}]){
    f.put(f.fast(100000,extra));
  }
  assert.equal(f.got.length,0);
});

test('unreadable verification leaves the local clock at its current anchor, never replays the old one', t=>{
  const f=setup(t);
  const a=f.fast(65000);
  f.put(a); f.step(200);f.check(a,65000,{ok:false,verifiedClock:false});
  assert.equal(f.s.clock.positionAt(),65500);
  assert.equal(f.s.getPlayerState().clockProvisional,false);
  f.step(1700);
  assert.equal(f.s.clock.positionAt(),65500);
  assert.equal(f.got.length,1);
});

test('a steady later template sample does not discard an in-flight same-frame audit', t=>{
  const f=setup(t,'playing');
  const long=f.fast(65000);
  f.put(long);
  f.step(350);
  f.put(f.fast(65000,{stage:'digits'}));
  assert.ok(f.s.uiPendingFast);
  assert.equal(f.got.length,1);
  f.check(long,80000);
  assert.equal(f.got.length,2);
  assert.ok(f.s.clock.positionAt()>80000);
});

test('fast OCR has its own 25ms timer, one read pending, and no late updates after stop',async t=>{
  let now=1_000_000;
  t.mock.method(Date,'now',()=>now);
  const intervals=[], cancelled=[];
  t.mock.method(global,'setInterval',(callback,ms)=>{
    const token={callback,ms}; intervals.push(token);return token;
  });
  t.mock.method(global,'clearInterval',(token)=>cancelled.push(token));
  const cacheDir=fs.mkdtempSync(path.join(os.tmpdir(),'fici-fast25-test-'));
  const s=new PlayerService({cacheDir});
  s._loadLyricsAndArt=()=>{};
  s._spawnBridge=()=>{s.uiRun='test-run'};
  s.iniReader.read=()=>null;
  t.after(()=>s.stop());
  t.after(()=>fs.rmSync(cacheDir,{recursive:true,force:true}));
  s.start(); s.start();
  assert.deepEqual(intervals.map(x=>x.ms),[250,25,100]);
  s._onBridgeState({type:'state',sourceAppId:'KuGou-fixture',title:'Ship',uiEpoch:1,status:'paused'});
  s.actualDurationMs=180000;
  now+=800;
  const mark=now-15;
  fs.writeFileSync(s.uiFastFile,JSON.stringify({stage:'fast',ok:true,positionMs:61000,durationMs:180000,
    recognizer:'digits-roi',generation:1,uiRun:s.uiRun,uiEpoch:1,observedAt:mark,
    captureStartAt:mark-2,captureEndAt:mark+2}));
  let reads=0, release, inside;
  const began=new Promise(r=>{inside=r;});
  const read=fs.promises.readFile;
  t.mock.method(fs.promises,'readFile',async(file,...args)=>{
    if(file===s.uiFastFile){
      reads++;
      await new Promise(r=>{release=r;inside();});
    }
    return read(file,...args);
  });
  const [,quick]=intervals;
  const pending=quick.callback();
  await began;
  await quick.callback();
  assert.equal(reads,1);
  s.stop();
  assert.deepEqual(cancelled,intervals);
  release();await pending;
  assert.equal(s.clock.positionAt(),0);
  assert.equal(s.uiFastInFlight,false);
});

test('an unchanged fast file is only inspected, not read and parsed on every check',async t=>{
  const f=setup(t);
  const p=f.fast(61000);
  fs.writeFileSync(f.s.uiFastFile,JSON.stringify(p));
  let reads=0;
  const read=fs.promises.readFile;
  t.mock.method(fs.promises,'readFile',(file,...args)=>{
    if(file===f.s.uiFastFile) reads++;
    return read(file,...args);
  });
  for(let i=0;i<10;i++) await f.s._pollFastUi();
  assert.equal(reads,1);
  assert.equal(f.got.length,1);
});

test('minimize/unavailable then restore cannot apply a reply from a previous visible surface',t=>{
  const f=setup(t);
  const early=f.fast(65000,{uiSurface:1});
  f.put(early);
  assert.ok(f.s.uiPendingFast);
  f.step(600);
  const vanished=f.fast(0,{uiSurface:2,ok:false,stage:'normal',error:'no-visible-kugou-window'});
  fs.writeFileSync(f.s.uiStateFile,JSON.stringify(vanished));
  f.s._pollUiState();
  assert.equal(f.s.uiPendingFast,null);
  f.check(early,89000);
  assert.equal(f.s.clock.positionAt(),65500);
  f.step(100);
  f.put(f.fast(31000,{uiSurface:3}));
  assert.equal(f.s.clock.positionAt(),31500);
});
