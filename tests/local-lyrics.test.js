'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { LocalLyricsStore, createLyricActions, MAX_BYTES } = require('../backend/local-lyrics');
const { PlayerService, makeSongKey } = require('../backend/player');

const text = '[ar:Example]\n[00:00.00]The city folds its map.\n[00:03.20][00:08.00]把灯留在窗边。';
const first = { songKey:'orange|demo|', title:'Orange', artist:'Demo', durationMs:12000 };
const second = { ...first, songKey:'blue|demo|', title:'Blue' };

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'floating-lrc-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const filename = path.join(dir,'my local lyrics.LRC');
  const directory = path.join(dir,'overrides');
  fs.writeFileSync(filename,text);
  return {dir, filename, directory, store:new LocalLyricsStore(directory)};
}

test('selected file becomes a persistent, song-scoped copy with all time tags, not a file link', t=>{
  const {store,filename,directory} = fixture(t);
  store.importFile(first,filename);
  assert.equal(fs.readdirSync(directory).length,1);
  assert.equal(fs.readdirSync(directory)[0].includes('test/first'),false);
  fs.unlinkSync(filename);
  const copy = new LocalLyricsStore(directory).load(first);
  assert.deepEqual(copy.lines.map(row=>row.start),[0,3200,8000]);
  assert.equal(copy.lines.at(-1).end,12000);
  assert.equal(copy.source,'local');
  assert.equal(copy.hasWordTiming,false);
  assert.equal(store.load(second),null);
});

test('restore removes only the app copy and never the source; duplicate restore is harmless', t=>{
  const {store,filename} = fixture(t);
  store.importFile(first,filename); store.importFile(second,filename);
  store.remove(first.songKey); store.remove(first.songKey);
  assert.equal(store.has(first.songKey),false);
  assert.equal(store.has(second.songKey),true);
  assert.equal(fs.readFileSync(filename,'utf8'),text);
});

test('malformed, oversized, mislabeled or expanded candidates leave the working lyrics untouched', t=>{
  const {store,filename,dir} = fixture(t); store.importFile(first,filename);
  for (const [body,ext] of [
    ['notes with no time tags','lrc'], ['[00:00.00]foo\0bar','lrc'],
    [Buffer.alloc(MAX_BYTES+1, 65),'lrc'], [text,'txt'],
    ['[00:00.00]'.repeat(400)+'x'.repeat(3500),'lrc'],
  ]) {
    const candidate=path.join(dir,'candidate.'+ext); fs.writeFileSync(candidate,body);
    assert.throws(()=>store.importFile(first,candidate));
    assert.equal(store.load(first).lines[0].text,'The city folds its map.');
  }
});

test('UTF-8 BOM, UTF-16LE / BE BOM, and a GBK Chinese example decode correctly', t=>{
  const {store,filename} = fixture(t);
  const le=Buffer.from('\uFEFF'+text,'utf16le');
  for (const buf of [Buffer.from('\uFEFF'+text),le,Buffer.from(le).swap16()]) {
    fs.writeFileSync(filename,buf); store.importFile(first,filename);
    assert.equal(store.load(first).lines[1].text,'把灯留在窗边。');
  }
  fs.writeFileSync(filename,Buffer.concat([Buffer.from('[00:00.0]'),Buffer.from('b2e2cad4','hex')]));
  store.importFile(first,filename); assert.equal(store.load(first).lines[0].text,'测试');
});

test('one native picker at a time, cancellation and changing songs never attach lyrics to the wrong song', async t=>{
  const {store,filename}=fixture(t); let active=first, finish, prompts=0, refreshes=0;
  const messages=[];
  const player={getPlayerState:()=>active,refreshLyricsForCurrent(){refreshes++;return true;}};
  const actions=createLyricActions({store,player:()=>player,
    pick:()=>{prompts++;return new Promise(resolve=>{finish=resolve;});},report:message=>messages.push(message)});
  assert.equal(await actions.choose(''),false);
  const a=actions.choose(first.songKey);
  assert.equal(await actions.choose(first.songKey),false);
  active=second; finish(filename);
  assert.equal(await a,false); assert.match(messages[0],/切换/);
  assert.equal(refreshes,0); assert.equal(store.has(first.songKey),false); assert.equal(store.has(second.songKey),false);
  const b=actions.choose(second.songKey); finish(null); assert.equal(await b,false);
  assert.equal(messages.length,1);
  const c=actions.choose(second.songKey); finish(filename); assert.equal(await c,true);
  assert.equal(prompts,3); assert.equal(refreshes,1);
  assert.equal(await actions.restore(first.songKey),false);
  assert.equal(await actions.restore(second.songKey),true);
  assert.equal(store.has(second.songKey),false);
});

test('PlayerService prefers imported lyrics offline, rejects stale responses and restores automatic cache', t=>{
  const {store,filename,dir}=fixture(t);
  const service=new PlayerService({cacheDir:path.join(dir,'cache'),localLyrics:store});
  t.after(()=>service.stop());
  let cached=0, cover=0;
  const auto={format:'lrc',source:'test-cache',hasWordTiming:false,lines:[{start:0,end:4000,text:'Automatic copy.'}]};
  service.cache.get=()=>{cached++;return {result:auto,songInfo:null};};
  service._fetchHighResCover=()=>{cover++;};
  service.track={...first,knownDurationMs:first.durationMs};
  service.actualDurationMs=first.durationMs;
  const states=[];service.on('lyrics',state=>states.push(state));
  assert.equal(service.refreshLyricsForCurrent(second.songKey),false);
  assert.equal(service.refreshLyricsForCurrent(first.songKey),true);
  const stale=service.fetchToken, previous=service.abortController.signal;
  store.importFile(first,filename);
  assert.equal(service.refreshLyricsForCurrent(first.songKey),true);
  assert.equal(previous.aborted,true);
  assert.equal(service.getLyricsState().source,'local'); assert.equal(cached,1); assert.equal(cover,1);
  service._applyLyricsResult(first,auto,null,stale); assert.equal(service.getLyricsState().source,'local');
  assert.equal(service.clock.durationMs,0); // an imported text must never rewrite the playback clock
  store.remove(first.songKey); service.refreshLyricsForCurrent(first.songKey);
  assert.equal(service.getLyricsState().source,'test-cache'); assert.equal(cached,2);
  assert.deepEqual(states.map(s=>s.source),['test-cache','local','test-cache']);
});

test('a damaged saved copy falls back to the automatic source, with no data loss elsewhere',t=>{
  const {store,filename,dir,directory}=fixture(t);store.importFile(first,filename);
  fs.writeFileSync(path.join(directory,fs.readdirSync(directory)[0]),'truncated');
  const service=new PlayerService({cacheDir:path.join(dir,'cache'),localLyrics:store});
  t.after(()=>service.stop()); service.track={...first};
  service.cache.get=()=>({result:{format:'lrc',lines:[{start:0,end:5000,text:'backup'}]},songInfo:null});
  service._fetchHighResCover=()=>{};
  service.refreshLyricsForCurrent(first.songKey);
  assert.equal(service.getLyricsState().lines[0].text,'backup');
  assert.equal(fs.readFileSync(filename,'utf8'),text);
});

test('missing album and artist refine without restarting the clock or losing local lyrics across restart',async t=>{
  const {store,filename,dir}=fixture(t);
  const service=new PlayerService({cacheDir:path.join(dir,'cache'),localLyrics:store});
  t.after(()=>service.stop());
  service.iniReader.read=()=>null; service._fetchHighResCover=()=>{};
  service.cache.get=()=>({result:{source:'auto',lines:[{start:0,end:22000,text:'Automatic.'}]}});
  const signal={title:'Fold the map',artist:'',album:'',durationMs:22000,positionMs:6700,status:'paused'};
  service._onBridgeState(signal);
  await new Promise(resolve=>setImmediate(resolve));
  const incomplete=service.getPlayerState(), live=incomplete.songKey;
  store.importFile({...incomplete,songKey:incomplete.localLyricsKey},filename);
  service.refreshLyricsForCurrent(live);
  const enriched={...signal,artist:'Ada Example',album:'Studio'};
  service._onBridgeState(enriched);
  const full=service.getPlayerState();
  assert.equal(full.songKey,live);
  assert.equal(full.localLyricsKey,makeSongKey(enriched));
  assert.equal(full.positionMs,signal.positionMs);
  assert.equal(store.has(incomplete.localLyricsKey),false);assert.equal(store.has(full.localLyricsKey),true);
  // A new file chosen after late metadata also targets the canonical recording.
  const actions=createLyricActions({store,player:()=>service,pick:async()=>filename,report:assert.fail});
  assert.equal(await actions.choose(live),true);
  service._onBridgeState({status:'idle'});
  service._onBridgeState(enriched);await new Promise(resolve=>setImmediate(resolve));
  assert.equal(service.getLyricsState().source,'local');
  assert.equal(service.getPlayerState().songKey,makeSongKey(enriched));
  const concert={...enriched,album:'Concert',durationMs:41000};
  service._onBridgeState(concert);await new Promise(resolve=>setImmediate(resolve));
  assert.equal(service.getPlayerState().songKey,makeSongKey(concert));
  assert.equal(service.getLyricsState().source,'auto');
  assert.equal(store.has(full.localLyricsKey),true);
});

test('refining incomplete metadata never overwrites a previously selected album copy',t=>{
  const {store,filename}=fixture(t);
  const plain={...first,songKey:'orange|demo|'}, album={...first,songKey:'orange|demo|studio'};
  store.importFile(plain,filename);
  fs.writeFileSync(filename,'[00:00.00]Already chosen for this studio recording.');
  store.importFile(album,filename);
  assert.equal(store.refine(plain.songKey,album.songKey),true);
  assert.equal(store.load(album).lines[0].text,'Already chosen for this studio recording.');
});

test('new recording with a different cover hash never inherits the previous artwork while waiting for bytes', t=>{
  const {dir}=fixture(t);const service=new PlayerService({cacheDir:path.join(dir,'cache')});
  t.after(()=>service.stop());service._loadLyricsAndArt=()=>{};service.iniReader.read=()=>null;
  service._onBridgeState({title:'Fold',artist:'Ada',album:'Studio',status:'paused',coverHash:'studio',coverBase64:Buffer.from('fixture A').toString('base64')});
  assert.equal(service.getPlayerState().hasCover,true);
  service._onBridgeState({title:'Fold',artist:'Ada',album:'Concert',status:'paused',coverHash:'new-concert'});
  assert.equal(service.getPlayerState().hasCover,false);
});
