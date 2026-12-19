'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path'), os=require('node:os');
const { SongAlignmentStore, alignmentLabel }=require('../backend/lyric-alignment');

function store(t) {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'floating-alignment-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  return {directory, alignment:new SongAlignmentStore(directory)};
}

test('calibration is per recording, persists across restart and is bounded',t=>{
  const {directory,alignment}=store(t);
  assert.equal(alignment.get('track|ada|studio'),0);
  assert.equal(alignment.set('track|ada|studio',130),true);
  assert.equal(alignment.get('track|ada|studio'),100);
  assert.equal(alignment.get('track|ada|concert'),0);
  const restarted=new SongAlignmentStore(directory);
  assert.equal(restarted.get('track|ada|studio'),100);
  assert.equal(restarted.set('track|ada|studio',999999),true);
  assert.equal(restarted.get('track|ada|studio'),2000);
  assert.equal(restarted.set('track|ada|studio',NaN),false);
  assert.equal(restarted.get('track|ada|studio'),2000);
});
test('late metadata promotes only the same recording, and an explicit reset wins',t=>{
  const {alignment}=store(t);
  alignment.set('track||',-300);
  assert.equal(alignment.refine('track||','track|ada|studio'),true);
  assert.equal(alignment.get('track|ada|studio'),-300);
  alignment.set('track|ada|studio',0);
  assert.equal(alignment.refine('track||','track|ada|studio'),false);
  assert.equal(alignment.get('track|ada|studio'),0);
  assert.equal(alignment.get('track|ada|concert'),0);
  assert.equal(alignmentLabel(-300),'对齐时间 · 延后 0.3 秒');
  assert.equal(alignmentLabel(100),'对齐时间 · 提前 0.1 秒');
});


test('restoring zero on a refined recording cannot revive its discarded incomplete alias after restart',t=>{
  const {directory, alignment}=store(t);
  alignment.set('track||',300);
  assert.equal(alignment.refine('track||','track|ada|studio'),true);
  alignment.set('track|ada|studio',0);
  const restarted=new SongAlignmentStore(directory);
  assert.equal(restarted.get('track||'),0);
  assert.equal(restarted.get('track|ada|studio'),0);
});
