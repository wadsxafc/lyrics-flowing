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

test('clock phase corrections slew at positive speed, while pause and real seeks cut off prior nudges',()=>{
  const {PlaybackClock}=require('../backend/player');
  const clock=new PlaybackClock(1);
  clock.reset(10000,1000,true);
  clock.setRate(.25,1000);
  const before=clock.positionAt(2000);
  assert.equal(clock.slewPhase(-120,2000),true);
  assert.equal(clock.positionAt(2000),before,'smoothing starts at the already visible position');
  const read=Array.from({length:1500},(_,i)=>clock.positionAt(2000+i*2));
  assert.ok(read.every((v,i)=>i===0 || v>=read[i-1]),'quarter-speed phase slew never runs backwards');
  assert.ok(clock.phaseRateAt(2200)>.19 && clock.phaseRateAt(2200)<.25);
  clock.setPlaying(false,3450);
  const paused=clock.positionAt(5000);
  assert.equal(paused,clock.positionAt(6000));
  assert.equal(clock.slewPhase(110,6000),false);
  clock.setPlaying(true,7000);
  clock.slewPhase(-60,7200);
  clock.sync(3000,7300,true);
  assert.equal(clock.positionAt(7300),3000,'real user seek remains instant');
  assert.equal(clock.phaseActiveAt(7300),false);
});

test('real presentation helper never rewinds a phase-blended same-track lyric line or word',()=>{
  const {activeIndex,runningPresentation}=require('../src/lyric-layout');
  // A measured high-delay-type discrepancy straddles both a line and a word.
  const lines=[{start:1000},{start:2000}];
  const words=[{start:1890},{start:1990},{start:2050}];
  const predicted=2010, observed=1895;
  const blend=runningPresentation(predicted,observed,1,.86,true);
  assert.equal(blend.position,predicted);
  assert.equal(activeIndex(lines,blend.position),1);
  assert.equal(activeIndex(words,blend.position),1);
  assert.ok(blend.rate>0 && blend.rate<1);
  assert.ok(runningPresentation(predicted,observed,1,1,false).position<predicted);
});
