'use strict';
const assert=require('node:assert/strict');
const {test}=require('node:test');
const {PlayerService}=require('../backend/player');
const cover=require('../backend/cover-positions');
const os=require('node:os'), path=require('node:path');

test('album crop follows stable artwork URLs, not the transient download signature or track',()=>{
  const a=cover.coverKeyFor('thumbnail-one','http://example.com/album/portrait.jpg?size=1080');
  const same=cover.coverKeyFor('thumbnail-two','https://example.com/album/portrait.jpg#anchor');
  const b=cover.coverKeyFor('thumbnail-three','https://example.com/album/landscape.jpg');
  assert.equal(a,same);
  assert.notEqual(a,b);
  const saved={};
  cover.rememberCoverPosition(saved,a,24.5,82);
  assert.deepEqual(cover.getCoverPosition(saved,same),{x:24.5,y:82});
  assert.equal(cover.getCoverPosition(saved,b),null);
});

test('malformed album crop data is ignored and old entries are pruned',()=>{
  let saved=cover.normalizeCoverPositions({'art:x':{x:101,y:-2},'bad/key':{x:1,y:2},'art:nan':{x:'no',y:50}});
  assert.deepEqual(saved,{'art:x':{x:100,y:0}});
  const keys=Array.from({length:510},(_,i)=>'art:'+i);
  for(const key of keys)cover.rememberCoverPosition(saved,key,75,50);
  assert.equal(Object.keys(saved).length,500);
  assert.equal(cover.getCoverPosition(saved,'art:x'),null);
  assert.deepEqual(cover.getCoverPosition(saved,keys.at(-1)),{x:75,y:50});
});

test('old artwork is not reported as the newly selected song; an actual reused thumbnail is',()=>{
  const service=new PlayerService({cacheDir:path.join(os.tmpdir(),'fici-portrait-isolated')});
  service.track={songKey:'old'};
  service._applyBridgeCover({coverHash:'synthetic-thumb', coverBase64:Buffer.from('synthetic pixels').toString('base64')}, Date.now());
  assert.equal(service.getCover().key,'smto:synthetic-thumb');
  service.track={songKey:'new'};
  assert.equal(service.getCover().buffer,null);
  service._applyBridgeCover({coverHash:'synthetic-thumb'}, Date.now());
  assert.equal(service.coverTrackKey,'new');
  assert.ok(service.getCover().buffer);
});

test('matching album URL unifies SMTC artwork and the high-resolution version',()=>{
  const service=new PlayerService({cacheDir:path.join(os.tmpdir(),'fici-portrait-isolated')});
  const url='https://example.com/album/blue.jpg';
  service.track={songKey:'track-b',album:'Fable'};
  service.currentSongInfo={album:'Other',coverUrl:url};
  service._applyBridgeCover({coverHash:'test',coverBase64:Buffer.from('borrowed fixture').toString('base64')},Date.now());
  service._syncCoverKeyFromMatch();
  assert.equal(service.getCover().key,'smto:test');
  service.currentSongInfo={album:'Fable',coverUrl:url};
  service._syncCoverKeyFromMatch();
  const canonical=service.getCover().key;
  assert.equal(canonical,cover.coverKeyFor('',url));
  service._setCover(Buffer.from('full fixture'),'image/jpeg',url);
  assert.equal(service.getCover().key,canonical);
});
