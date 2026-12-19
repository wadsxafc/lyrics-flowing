'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {PassThrough}=require('node:stream');
const {frameReader,HEADER,MAX_PAYLOAD}=require('../backend/ocr-push-frame');
const {PlayerService}=require('../backend/player');
const os=require('node:os'),path=require('node:path'),fs=require('node:fs');
const RUN='11111111-2222-3333-4444-555555555555', OTHER='11111111-2222-3333-4444-aaaaaaaaaaaa';
const beat=()=>new Promise(r=>setImmediate(r));
function wire(body,separator='\n'){
  const data=JSON.stringify(body);
  return Buffer.from(HEADER+Buffer.byteLength(data)+':'+data+separator,'ascii');
}
function packet(generation=1,positionMs=61000,stage='fast',when=1000800,extra={}){
  return {stage,generation,positionMs,uiEpoch:1,uiSurface:1,durationMs:180000,
    observedAt:when,captureStartAt:when-2,captureEndAt:when+2,
    recognizer:stage==='verify'?'windows-roi':'digits-roi',...extra};
}
function message(seq,sample,run=RUN) {
  return wire(sample ? {type:'evidence',run,seq,sample} : {type:'hello',run,seq});
}

test('OCR wire handles partial, concatenated and CRLF bytes without an incomplete event',()=>{
  const received=[];let bad=0;
  const r=frameReader(x=>received.push(x),()=>bad++);
  const a=message(1),b=message(2,packet());
  r.write(a.subarray(0,9));assert.deepEqual(received,[]);
  r.write(a.subarray(9));assert.equal(received.length,1);
  r.write(Buffer.concat([b.subarray(0,-1),Buffer.from('\r\n'),b.subarray(0,45)]));
  assert.equal(received.length,2);
  assert.equal(received[1].sample.positionMs,61000);
  r.close();
  r.write(message(3,packet(2,26000)));assert.equal(received.length,3);
  assert.equal(bad,0);
});

test('oversized, length-mismatched and non-allowlisted OCR payloads cannot hide a subsequent valid line',()=>{
  const received=[];let bad=0;
  const r=frameReader(x=>received.push(x),()=>bad++);
  r.write(Buffer.alloc(MAX_PAYLOAD*1000,65));
  r.write(Buffer.concat([Buffer.from('discard until here\n'),message(1)]));
  assert.deepEqual(received.map(p=>p.seq),[1]);
  for(const buffer of [
    Buffer.from('FICI-OCR/1:6:{}\n'),Buffer.from('FICI-OCR/1:0002:{}\n'),
    message(2,packet(1,-10000)),message(2,packet(1,60500)),
    message(2,packet(1,61000,'fast',1000800,{raw:'not allowed'})),
    message(2,packet(1,61000,'digits')),
  ]) r.write(buffer);
  r.write(message(3,packet(2,30000)));
  assert.deepEqual(received.map(p=>p.seq),[1,3]);
  assert.equal(bad,7);
});

test('numeric audit-only and trusted verification stages, but not ordinary digit spam',()=>{
  const received=[];
  const r=frameReader(x=>received.push(x),()=>{});
  const edge={previousPositionMs:60000,previousStartMonoMs:5000,previousEndMonoMs:5004,
    startMonoMs:5025,endMonoMs:5029};
  r.write(message(1));
  r.write(message(2,packet(1,61000,'digits',1000800,{phaseEdge:edge})));
  r.write(message(3,packet(1,61000,'verify')));
  assert.equal(received[1].sample.phaseEdge.previousPositionMs,60000);
  assert.equal(received[2].sample.verifiedClock,true);
  assert.equal(received[2].sample.uiRun,RUN);
});

function local(t,nonce=RUN){
  let now=1_000_000;
  t.mock.method(Date,'now',()=>now);
  const timers=new Set();
  t.mock.method(global,'setInterval',(callback,ms)=>{
    const token={callback,ms};timers.add(token);return token;
  });
  t.mock.method(global,'clearInterval',timer=>timers.delete(timer));
  const cacheDir=fs.mkdtempSync(path.join(os.tmpdir(),'fici-ocr-push-t-'));
  const s=new PlayerService({cacheDir});
  s._loadLyricsAndArt=()=>{};
  s._spawnBridge=()=>{};
  s.iniReader.read=()=>null;
  s.uiRun=nonce;
  s.start();
  s._onBridgeState({type:'state',sourceAppId:'KuGou-fixture',title:'Test passage',uiEpoch:1,status:'paused'});
  s.actualDurationMs=180000;
  now+=850;
  const sent=[];
  s.on('player',p=>sent.push(p));
  t.after(()=>s.stop());
  t.after(()=>fs.rmSync(cacheDir,{recursive:true,force:true}));
  function attach(){
    const stdout=new PassThrough();
    const child={stdout,removeAllListeners(){},kill(){}};
    s.bridge=child;
    s._attachOcrPush(child,s.uiRun);
    return stdout;
  }
  return {s,timers,sent,attach,now:()=>now,tick:(delta=100)=>{now+=delta;}};
}

test('push feeds unchanged trust check, not duplicate replay or a stale other generation',async t=>{
  const f=local(t);
  const c=f.attach();
  c.write(message(2,packet()));
  await beat();assert.equal(f.sent.length,0,'valid run still requires handshake');
  c.write(message(1));
  assert.deepEqual([...f.timers].map(t=>t.ms).sort((a,b)=>a-b),[100,250,250]);
  const old=packet(1,61000,'fast',f.now()-10);
  c.write(message(2,old));await beat();
  assert.deepEqual(f.sent.map(s=>s.positionMs),[61500]);
  fs.writeFileSync(f.s.uiFastFile,JSON.stringify({...old,ok:true,uiRun:RUN}));
  await f.s._pollFastUi(); // the backup hard copy is the same sample, not a second seek
  assert.deepEqual(f.sent.map(s=>s.positionMs),[61500]);
  f.tick(150);
  c.write(message(3,packet(2,45000,'fast',f.now()-10),OTHER));await beat();
  c.write(message(3,packet(2,24000,'fast',f.now()-10)));await beat();
  c.write(message(4,{...old,stage:'verify',recognizer:'windows-roi',positionMs:77000}));await beat();
  c.write(message(3,packet(3,80000,'fast',f.now()-10)));await beat();
  assert.deepEqual(f.sent.map(s=>s.positionMs),[61500,24500]);
});

test('same chunk with valid fast and audit coalesces, closing or a bad line restores one 25ms file timer',async t=>{
  const f=local(t);
  const c=f.attach();
  c.write(message(1));
  const a=packet(1,90000,'fast',f.now()-10);
  c.write(Buffer.concat([message(2,a),message(3,{...a,stage:'verify',recognizer:'windows-roi',positionMs:60000})]));
  await beat();assert.deepEqual(f.sent.map(s=>[s.positionMs,s.clockProvisional]),[[60500,false]]);
  c.write(Buffer.from('FICI-OCR/1:9999:{}\n'));
  assert.deepEqual([...f.timers].map(t=>t.ms).sort((a,b)=>a-b),[25,100,250]);
  f.tick();
  c.write(message(4,packet(2,12000,'fast',f.now()-10)));await beat();
  assert.deepEqual([...f.timers].map(t=>t.ms).sort((a,b)=>a-b),[100,250,250]);
  c.end();await beat();
  assert.deepEqual([...f.timers].map(t=>t.ms).sort((a,b)=>a-b),[25,100,250]);
  f.tick();
  fs.writeFileSync(f.s.uiFastFile,JSON.stringify({...packet(3,98000,'fast',f.now()-10),ok:true,uiRun:RUN}));
  await f.s._pollFastUi();
  assert.deepEqual(f.sent.map(s=>s.positionMs),[60500,12500,98500]);
  f.s.stop();assert.equal(f.timers.size,0);
});

test('a partial message cannot change time on child exit; only current restarted run can activate',async t=>{
  const f=local(t);
  const before=f.attach();
  before.write(message(1));
  const incomplete=message(2,packet()).subarray(0,-2);
  before.write(incomplete);
  before.end();
  await beat();
  assert.equal(f.sent.length,0);
  f.s._detachOcrPush();
  f.s.uiRun=OTHER;
  const after=f.attach();
  after.write(message(1));
  after.write(message(2,packet()));
  await beat();
  assert.equal(f.s.uiPushHealthy,false);
  after.write(message(1,null,OTHER));
  after.write(message(2,packet(1,61000,'fast',f.now()-10),OTHER));
  await beat();
  assert.equal(f.s.uiPushHealthy,true);
  assert.equal(f.sent[0].positionMs,61500);
});

test('first fast packet can arrive before current media identity, but cannot outlive its bounded slot',async t=>{
  const f=local(t);f.s.bridgeReady=false;
  const c=f.attach();
  c.write(message(1));
  c.write(message(2,packet(1,61000,'fast',f.now()-8)));
  await beat();
  assert.equal(f.sent.length,0);
  assert.equal(f.s.uiEarlyPush.sample.generation,1);
  f.tick(160);
  f.s._onBridgeState({type:'state',sourceAppId:'KuGou-fixture',title:'Test passage',uiEpoch:1,status:'paused'});
  assert.ok(f.sent.some(p=>p.positionMs===61500&&p.clockProvisional));
  f.s.bridgeReady=false;
  c.write(message(3,packet(2,71000,'fast',f.now()-8)));
  await beat();
  f.tick(520);
  f.s._onBridgeState({type:'state',sourceAppId:'KuGou-fixture',title:'Test passage',uiEpoch:1,status:'paused'});
  assert.ok(!f.sent.some(p=>p.positionMs===71500));
});
