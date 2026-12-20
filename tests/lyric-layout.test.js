'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { groupSpans, activeIndex } = require('../src/lyric-layout');

for (const size of [1, 7, 12, 27, 28, 30, 2000]) {
  test(`all ${size} timed words retain their order within seven slots`, () => {
    const spans = Array.from({ length: size }, (_, i) => ({ start: 3*i, end: 3*i+2 }));
    const groups = groupSpans(spans, 7);
    assert.equal(groups.length, Math.min(7, size));
    assert.deepEqual(groups.flatMap(g => spans.filter(w => w.start >= g.start && w.end <= g.end)), spans);
    assert.deepEqual(groupSpans(spans, 7), groups);
  });
}
test('one slot keeps a complete line and five slots also work for messages', () => {
  const spans = Array.from({length: 45}, (_, i) => ({start: i*2, end: 2*i+1}));
  assert.deepEqual(groupSpans(spans, 1), [{start:0,end:89}]);
  assert.equal(groupSpans(spans, 5).length, 5);
});
test('seeking backwards and duplicate timestamps select the original active lyric', () => {
  const rows = [20, 25, 25, 50, 80].map(start=>({start}));
  for (const [p, expected] of [[100,4],[49,2],[25,2],[24,0],[0,-1],[50,3]])
    assert.equal(activeIndex(rows,p), expected);
  assert.equal(activeIndex([],0),-1);
});

const {followingEntranceMs} = require('../src/lyric-layout');
test('later lines never change timestamps and adapt their motion to cue, line and speed', () => {
  const fast = {start:1000, end:1300, words:[
    {text:'hey', start:1000, end:1060}, {text:'ho', start:1060, end:1180}]};
  assert.equal(followingEntranceMs(fast, 1350, 1000, 1), 30);
  assert.equal(followingEntranceMs(fast, 1350, 1000, 2), 15);
  assert.equal(followingEntranceMs({start:1000,end:5000}, 5000, 1000, 1), 180);
  assert.equal(followingEntranceMs({start:1000,end:5000}, 1060, 1000, 1), 20);
  assert.equal(followingEntranceMs({start:1000,end:5000}, 1060, 1063, 1), 0);
  assert.equal(followingEntranceMs({start:1000,end:5000}, undefined, 1000, 1), 180);
  assert.equal(fast.words[1].start, 1060);
});
