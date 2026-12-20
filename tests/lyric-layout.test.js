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

const {followingRevealMs} = require('../src/lyric-layout');
test('the 34% white reveal reads fast words without changing any cue or shortening geometry', () => {
  const fast = Object.freeze({text:'hey',start:1000,end:1060});
  const next = Object.freeze({text:'ho',start:1060,end:1120});
  const full = 640, fadeEnd = 0.34;
  const revealBy = (token,start,position,rate) => Math.round(fadeEnd*followingRevealMs(full,token,start,position,rate));
  assert.equal(revealBy(fast,1120,1000,1),30);
  assert.equal(revealBy(fast,1120,1000,2),15);
  assert.equal(revealBy(next,1120,1000,1),60,'an upcoming word uses the rest of the visible line as well');
  assert.equal(revealBy(next,1120,1110,1),5);
  assert.equal(revealBy(next,1120,1125,1),0);
  const long = Object.freeze({text:'sustained',start:2000,end:2900});
  assert.equal(followingRevealMs(full,long,3400,2000,1),full);
  assert.equal(followingRevealMs(full,long,undefined,1950,1),full);
  assert.equal(fast.start,1000);
});
