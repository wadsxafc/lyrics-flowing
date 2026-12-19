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
  function write(file,payload){
    fs.writeFileSync(file+'.tmp',JSON.stringify(payload));
    fs.renameSync(file+'.tmp',file);
  }
  const fast=(positionMs, extra={})=>({ok:true, stage:'fast',uiRun:s.uiRun,uiEpoch:s.smct.uiEpoch,
    generation:++seq, durationMs:180000,positionMs,recognizer:'digits-roi',
    observedAt:now-22,captureStartAt:now-26,captureEndAt:now-18,...extra});
  const reply=(a,positionMs=a.positionMs,extra={})=>({...a, stage:'verify',positionMs,
    recognizer:'windows-roi',verifiedClock:true,...extra});
  const publishFast=p=>write(s.uiStateFile,p);
  const publishVerify=p=>write(s.uiVerifyFile,p);
  t.after(()=>{s.stop(); fs.rmSync(cacheDir,{recursive:true,force:true});});
  return {s,fast,reply,publishFast,publishVerify,got,put: p=>{publishFast(p);s._pollUiState();},
    check:(a,p,extra)=>{publishVerify(reply(a,p,extra));s._pollUiState();},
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
  f.s._pollUiState(); // repeated read is not a duplicate correction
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
  f.publishFast(a);f.publishVerify(f.reply(a,60000));f.s._tick();
  assert.deepEqual(f.got.map(p=>[p.positionMs,p.clockProvisional]),[[60500,false]]);
});

test('false speculation contradicted before consumption never changes an already-correct clock', t=>{
  const f=setup(t);
  const a=f.fast(100000);
  f.publishFast(a);f.publishVerify(f.reply(a,10000));f.s._tick();
  assert.deepEqual(f.got.map(p=>[p.positionMs,p.clockProvisional]),[[10000,false]]);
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
  f.publishFast(b); f.publishVerify(f.reply(a,69000)); f.s._pollUiState();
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
