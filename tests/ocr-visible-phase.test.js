'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {UiVisiblePhase}=require('../backend/player');
const zero=900000;
function view(sec,options={}){
  const mid=sec*1000+300;
  const p=sec*1000;
  const stamp=options.stamp??(zero+mid+13);
  const phaseEdge={previousPositionMs:p-1000,previousStartMonoMs:mid-12,
    previousEndMonoMs:mid-10,startMonoMs:mid+13,endMonoMs:mid+15,...options.edge};
  return {stage:'digits',positionMs:p,captureStartAt:stamp,captureEndAt:stamp+2,observedAt:stamp+1,
    phaseEdge,...options.sample};
}
function consume(model,frame,shift=0,options={}){
  const now=frame.captureEndAt+42;
  return model.observe(frame,{now,rate:1,playing:true,smtcCurrent:false,
    clockPosition:now-zero+shift,key:'present-track',...options});
}
test('two/three natural monotonic edges narrow coarse phase without making a seek',()=>{
  const phase=new UiVisiblePhase();
  assert.equal(consume(phase,view(61)),null);
  const second=consume(phase,view(62));
  assert.equal(second.deltaMs,-120);
  assert.equal(second.bracketMs,27);
  const third=consume(phase,view(63),second.deltaMs);
  assert.equal(third.deltaMs,-120);
  const fourth=consume(phase,view(64),second.deltaMs+third.deltaMs);
  assert.ok(fourth.deltaMs>-120 && fourth.deltaMs<0);
  assert.equal(consume(phase,view(65),-300),null);
});
test('pause, hard system timeline, track change, skips, negative positions and late edges abstain',()=>{
  const one=new UiVisiblePhase();
  consume(one,view(61));
  assert.equal(consume(one,view(62),0,{playing:false}),null);
  assert.equal(consume(one,view(63)),null);
  assert.equal(consume(one,view(64),0,{smtcCurrent:true}),null);
  assert.equal(consume(one,view(65),0,{key:'different-song'}),null);
  assert.equal(consume(one,view(68),0,{key:'different-song'}),null);
  assert.equal(consume(one,view(69,{sample:{positionMs:-1}}),0,{key:'different-song'}),null);
  const late=view(70);
  assert.equal(consume(one,late,0,{now:late.captureEndAt+721}),null);
});
test('monotonic brackets reject overlapping or a broad camera stall; a large discontinuity remains a seek',()=>{
  let model=new UiVisiblePhase();
  consume(model,view(81));
  assert.equal(consume(model,view(82,{edge:{previousEndMonoMs:84000}})),null);
  assert.equal(consume(model,view(83)),null);
  assert.equal(consume(model,view(84,{edge:{previousStartMonoMs:83000}})),null);
  model=new UiVisiblePhase();
  consume(model,view(91));
  assert.equal(consume(model,view(92),1200),null);
});
test('shifted wall epoch, old generation and duplicate screenshots cannot create two edges',()=>{
  const model=new UiVisiblePhase();
  consume(model,view(91));
  assert.equal(consume(model,view(91)),null);
  assert.equal(consume(model,view(92,{stamp:zero+92313+55})),null);
});
