'use strict';

/*
 * Synthetic, seeded comparison of two actual UiTimeSync implementations.
 * Run with node tools/measure-timing.cjs /path/to/93a4357/checkout.
 * Assumes a normal-speed drawn clock that rounds down to whole seconds.
 */
const path=require('node:path');
const { UiTimeSync }=require('../backend/player');
const { snapshotPosition }=require('../src/lyric-layout');
const oldPath=process.argv[2];
if(!oldPath)throw Error('Give the path to the previous checkout (93a4357).');
const Reference=require(path.resolve(oldPath,'backend/player')).UiTimeSync;
const base=1_000_000, count=500;
const round=n=>Math.round(n);
function percentile(arr,p=0.95){
  return round([...arr].sort((a,b)=>a-b)[Math.ceil(arr.length*p)-1]);
}
function measure(Sync,stampIsPrecise,seek,addGlitch=false){
  // Give each comparison identical truth, scheduler jitter, capture and decode delay.
  let seed=20261219;
  const rand=(a,b)=>a+(b-a)*((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/2**32);
  const results={start:[],steady:[],after2:[],after7:[], within500MsAfter2:0,within500MsAfter7:0, falseJumps:0};
  for(let trial=0;trial<count;trial++){
    const sync=new Sync();
    const phase=64_000+rand(0,1000);
    let delta=0,posAtBase=0;
    for(let i=0;i<15;i++){
      if(i)delta+=round(rand(730,870));
      const captured=base+delta;
      const prepare=round(rand(20,240));
      const halfCapture=round(rand(2,26));
      const recognized=captured+round(rand(35,400))+halfCapture;
      const truth=phase+delta+(i>=7?seek:0);
      const seen=Math.floor(truth/1000)*1000+(addGlitch && trial%5===0 && i===7?60000:0);
      const sample={ok:true,durationMs:180000,positionMs:seen,observedAt:captured-prepare};
      if(stampIsPrecise){
        sample.observedAt=captured;
        sample.captureStartAt=captured-halfCapture;
        sample.captureEndAt=captured+halfCapture;
      }
      const predicted=posAtBase+recognized-base;
      const fix=sync.observe(sample,{now:recognized,playing:true,clockPosition:predicted,knownDurationMs:180000});
      if(Number.isFinite(fix?.positionMs)){
        const changed=fix.positionMs-predicted;
        if(seek===0&&i>=7&&Math.abs(changed)>280)results.falseJumps++;
        posAtBase=fix.positionMs-recognized+base;
      }
      const error=Math.abs(posAtBase+recognized-base-truth-recognized+captured);
      // Difference between the running estimate and the truth at recognition.
      if(i===1)results.start.push(error);
      if(i===6)results.steady.push(error);
      if(i===8){results.after2.push(error);if(error<=500)results.within500MsAfter2++;}
      if(i===13){results.after7.push(error);if(error<=500)results.within500MsAfter7++;}
    }
  }
  return { initial2P95:percentile(results.start), steady7P95:percentile(results.steady),
    after2P95:percentile(results.after2),after7P95:percentile(results.after7),
    within500MsAfter2:results.within500MsAfter2,within500MsAfter7:results.within500MsAfter7,
    falseJumps:results.falseJumps };
}
console.log('Synthetic input:',count,'phase traces per row; 1×, floor-to-seconds, 730–870ms capture interval, 20–240ms prepare, 35–400ms recognize.');
console.log('All error percentiles are ms; fields within500… are counts out of '+count+'. A short seek may need several agreeing captures.');
for(const row of [[0,false],[0,true],[1000,false],[-1000,false],[2000,false],[-2000,false]]){
  console.log(JSON.stringify({seekMs:row[0],oneSixtySecondOcrGlitchInEveryFifthRun:row[1],
    previous:measure(Reference,false,...row),candidate:measure(UiTimeSync,true,...row)}));
}
console.log('Renderer elapsed-time projection; not display/speaker latency:',
  [0,40,120,200,350].map(age=>({
    packetAgeMs:age,oldClockErrorMs:age,newClockErrorMs:
      16000+age-snapshotPosition({status:'playing',positionMs:16000,positionSampledAt:base},base+age),
  })));
