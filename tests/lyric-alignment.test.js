'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path'), os=require('node:os');
const { SongAlignmentStore, alignmentLabel, formatLyricDiagnostic }=require('../backend/lyric-alignment');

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
  assert.equal(alignmentLabel(-300),'当前：延后 0.3 秒');
  assert.equal(alignmentLabel(100),'当前：提前 0.1 秒');
});
test('clipboard diagnostics include only allowed enum labels and no song, ID, token, path or words',()=>{
  const result=formatLyricDiagnostic({source:'automatic',cache:'notice-skipped',lookupMode:'metadata',
    clockSource:'ocr',noticeRejected:true,title:'TRACK_SECRET',token:'TOKEN_SECRET',path:'PRIVATE_PATH',
    lyrics:'RAW_WORDS',hash:'FILE_HASH'});
  assert.equal(result.split('\n').length,5);
  assert.match(result,/按歌名和歌手/);
  assert.match(result,/跳过缓存中的纯音乐占位/);
  assert.match(result,/纯音乐占位：已拒绝/);
  assert.match(result,/酷狗窗口整秒读数/);
  assert.doesNotMatch(result,/SECRET|PRIVATE_PATH|RAW_WORDS|FILE_HASH/);
  assert.doesNotMatch(formatLyricDiagnostic({clockSource:'EXTRA_STRING',source:'foo'}),/EXTRA_STRING|foo/);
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
