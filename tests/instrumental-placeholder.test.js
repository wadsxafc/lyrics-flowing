'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const lyrics = require('../backend/lyrics');
const { LyricsDiskCache, PlayerService } = require('../backend/player');

const track = { title: '燕子尾巴上的灯', artist: '阿芦、阿端', album: '纸做的雨' };
const notice = '纯音乐，请欣赏';
const real = '一盏灯把整条路照成浅蓝';
const timing = { ...track, durationMs: 238000 };
const lrc = text => '[00:00.00]'+text;
const krc = text => '[0,238000]'+text;
const encode = text => Buffer.from(text, 'utf8').toString('base64');
const marker = (kind = 'krc') => ({ format:kind, content: encode((kind === 'krc' ? krc : lrc)(notice)) });
const candidate = (id, extra) => ({ id, accesskey:'fixture', song:track.title, singer:track.artist,
  duration:238000, score:75, ...extra });
const playable = {format:'lrc',lines:[{text:real,start:0,end:238000}]};

function mockRequest(t, respond) {
  const calls = [];
  t.mock.method(https, 'get', (input, _options, callback) => {
    const url = new URL(input);
    const res = new EventEmitter();
    const req = new EventEmitter();
    req.destroy = () => {};
    res.statusCode = 200;
    res.headers = {};
    calls.push(url);
    const data = respond(url);
    queueMicrotask(() => {
      callback(res);
      res.emit('data', Buffer.from(JSON.stringify(data)));
      res.emit('end');
    });
    return req;
  });
  return calls;
}

test('one notice-only KRC or LRC is not a valid online lyric, but a real one-line lyric still is', () => {
  assert.equal(lyrics._internal.parseDownloadedLyrics(marker('krc'),timing),null);
  assert.equal(lyrics._internal.parseDownloadedLyrics(marker('lrc'),timing),null);
  assert.equal(lyrics._internal.parseDownloadedLyrics({format:'lrc',content:encode(
    '[00:00.00]作词：纸船\n[00:01.00]本歌曲为純音樂，請您欣賞。\n[00:03.00]纯音乐、请欣赏'
  )},timing),null);
  assert.equal(lyrics._internal.parseDownloadedLyrics({format:'lrc',content:encode(lrc(real))},timing).lines[0].text,real);
  assert.equal(lyrics._internal.parseDownloadedLyrics({
    format:'lrc',content:encode(lrc('如果你想欣赏纯音乐，就试着听听雨'))
  },timing).lines.length,1);
  // Existing local/manual import uses parseLrc directly, not online filters.
  assert.equal(lyrics.parseLrc(lrc(notice),timing).lines[0].text,notice);
});

test('exact metadata and best score do not make a timed service notice usable; try the next candidate', async t => {
  const calls=mockRequest(t,url => {
    if(url.hostname==='krcs.kugou.com') return {status:200,candidates:[
      candidate('marker',{product_from:'官方推荐歌词'}),
      candidate('real',{product_from:'普通用户歌词'}),
    ]};
    assert.equal(url.hostname,'lyrics.kugou.com');
    const isReal=url.searchParams.get('id')==='real';
    const content=isReal?real:notice;
    return {status:200,content:encode((url.searchParams.get('fmt')==='krc'?krc:lrc)(content))};
  });
  const result=await lyrics.fetchLyrics({...timing,songInfo:{...timing,hash:'same-id'}});
  assert.equal(result.lines[0].text,real);
  const downloads=calls.filter(u=>u.hostname==='lyrics.kugou.com').map(u=>u.searchParams.get('id'));
  assert.deepEqual(downloads,['marker','marker','real']);
});

test('escape a stale hash, reject an explicit accompaniment or unpinned other singer, and find the vocal', async t => {
  const calls=mockRequest(t,url => {
    if(url.hostname==='krcs.kugou.com') {
      return {status:200,candidates:url.searchParams.get('hash') ? [candidate('marker')] : [
        candidate('other-artist',{singer:'不相关的测试歌手'}),
        candidate('instrumental',{song:track.title+' (纯音乐)'}),
        candidate('preview',{song:track.title+' (试听)'}),
        candidate('real',{singer:'阿端、阿芦'}),
      ]};
    }
    assert.equal(url.hostname,'lyrics.kugou.com');
    const id=url.searchParams.get('id');
    assert.ok(['marker','real'].includes(id),'known incompatible candidates must not be downloaded');
    return {status:200,content:encode(krc(id==='marker'?notice:real))};
  });
  const result=await lyrics.fetchLyrics({...timing,songInfo:{...timing,hash:'same-id'}});
  assert.equal(result.lines[0].text,real);
  assert.equal(result.matchedSong.artist,'阿端、阿芦');
  assert.equal(result.matchedSong.durationMs,238000);
  assert.equal(result.matchedSong.hash,undefined,'unpinned result must not carry the discarded pin');
  const searches=calls.filter(u=>u.hostname==='krcs.kugou.com');
  assert.deepEqual(searches.map(u=>u.searchParams.get('hash')),['same-id','']);
  assert.equal(searches[1].searchParams.get('keyword'),track.artist+' - '+track.title);
});

test('when every lookup returns only the service notice, surface no lyrics, not a misleading line', async t => {
  mockRequest(t,url=>url.hostname==='krcs.kugou.com'?
    {status:200,candidates:[candidate('empty')]}:{status:200,content:encode(krc(notice))});
  assert.equal(await lyrics.fetchLyrics({...timing,songInfo:{...timing,hash:'a'}}),null);
});

test('v4 cache no longer reopens an instrumental notice; keep a good cache entry', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'floating-placeholder-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const cache=new LyricsDiskCache(dir);
  cache.set(track,{result:{...playable,lines:[{text:notice,start:0,end:238000}]}});
  const other={...track,title:'另一首测试曲'};
  cache.set(other,{result:playable});
  assert.equal(cache.get(track),null);
  const restarted=new LyricsDiskCache(dir);
  assert.equal(restarted.get(track),null);
  assert.deepEqual(restarted.get(other).result,playable);
});

test('PlayerService uses the actual track duration in lyric lookup, not an earlier candidate guess', async t => {
  t.mock.method(lyrics,'searchKugouSong',async()=>({best:{...track,durationMs:231000,hash:'simulated'}}));
  const lookup=t.mock.method(lyrics,'fetchLyrics',async(args)=>{
    assert.equal(args.durationMs,238000);
    return { ...playable, source:'test' };
  });
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'floating-candidate-duration-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const service=new PlayerService({cacheDir:dir});
  service.iniReader.read=()=>null;
  service._onBridgeState({type:'state',...timing,positionMs:37000,status:'paused'});
  const [state]=await once(service,'lyrics');
  assert.equal(state.status,'loading');
  const [ready]=await once(service,'lyrics');
  assert.equal(ready.status,'ready');
  assert.equal(ready.lines[0].text,real);
  assert.equal(lookup.mock.callCount(),1);
});

test('a local diagnostic can distinguish a skipped legacy cache from a normal cold lookup; old bytes stay intact',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'floating-legacy-lyrics-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const cache=new LyricsDiskCache(dir);
  const local=cache._path(track);
  fs.mkdirSync(path.dirname(local),{recursive:true});
  const old=JSON.stringify({version:4,result:playable});
  fs.writeFileSync(local,old);
  let reused=false, notice=false;
  assert.equal(cache.get(track,()=>{notice=true;},()=>{reused=true;}),null);
  assert.equal(reused,true);
  assert.equal(notice,false);
  assert.equal(fs.readFileSync(local,'utf8'),old);
});

test('remove a precise instrumental notice inside otherwise valid words, without erasing a real nearby line',()=>{
  const text='[00:01.00]该歌曲为纯音乐，暂时没有歌词\n[00:03.00]'+real+'\n[00:04.00]她说纯音乐很好听';
  let dropped=0;
  const result=lyrics._internal.parseDownloadedLyrics({format:'lrc',content:encode(text)},timing,()=>{ dropped++; });
  assert.equal(dropped,1);
  assert.deepEqual(result.lines.map(l=>[l.index,l.text]),[[0,real],[1,'她说纯音乐很好听']]);
});

test('clearly different known duration and explicit live/remix variants are not selected for a studio track',async t=>{
  const calls=mockRequest(t,url=>{
    if(url.hostname==='krcs.kugou.com') return {status:200,candidates:[
      candidate('live',{song:track.title+' (Live)',duration:240000}),
      candidate('remix',{song:track.title+' (DJ版)',duration:238000}),
      candidate('long-unknown',{duration:180000}),
      candidate('real',{duration:239000}),
    ]};
    assert.equal(url.searchParams.get('id'),'real');
    return {status:200,content:encode(krc(real))};
  });
  const result=await lyrics.fetchLyrics({...timing,actualDurationMs:238000,songInfo:{...timing,hash:'known-id'}});
  assert.equal(result.lines[0].text,real);
  assert.deepEqual(calls.filter(u=>u.hostname==='lyrics.kugou.com').map(u=>u.searchParams.get('id')),['real']);
});

test('a guessed hash still cannot override a clearly different singer; an unpinned match may recover',async t=>{
  const foreign=candidate('foreign',{singer:'灰纸风筝'});
  const good=candidate('real');
  const calls=mockRequest(t,url=>{
    if(url.hostname==='krcs.kugou.com') return {status:200,candidates:url.searchParams.get('hash')?[foreign]:[foreign,good]};
    assert.equal(url.searchParams.get('id'),'real');
    return {status:200,content:encode(krc(real))};
  });
  const result=await lyrics.fetchLyrics({...timing,songInfo:{...timing,hash:'ambiguously-matched'}});
  assert.equal(result.lines[0].text,real);
  assert.equal(result.lookupMode,'metadata');
  assert.equal(calls.filter(u=>u.hostname==='lyrics.kugou.com').length,1);
});


function temporaryService(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'floating-recording-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const service=new PlayerService({cacheDir:dir});
  service.iniReader.read=()=>null;
  return service;
}

function readyAfter(service) {
  return new Promise(resolve=>{
    const listener=state=>{
      if(state.status!=='ready') return;
      service.off('lyrics',listener);
      resolve(state);
    };
    service.on('lyrics',listener);
  });
}

test('an in-flight selected recording is revalidated when trusted duration arrives; no wrong lyric frame',async t=>{
  const service=temporaryService(t), visible=[];
  service.on('lyrics',state=>{if(state.status==='ready') visible.push(state.lines[0].text);});
  t.mock.method(lyrics,'searchKugouSong',async()=>({best:{...track,durationMs:238000,hash:'first-guess'}}));
  let supplyOld, entered;
  const waiting=new Promise(resolve=>{entered=resolve;});
  const old=new Promise(resolve=>{supplyOld=resolve;});
  let count=0;
  t.mock.method(lyrics,'fetchLyrics',async(args)=>{
    if (++count === 1) { assert.equal(args.actualDurationMs,0); entered(); return old; }
    assert.equal(args.actualDurationMs,238000);
    return {...playable,matchedSong:{...track,durationMs:238000}};
  });
  const final=readyAfter(service);
  service._onBridgeState({type:'state',...timing,durationMs:0,positionMs:0,status:'paused'});
  await waiting;
  service._onBridgeState({type:'state',...timing,positionMs:37000,status:'paused'});
  supplyOld({...playable,lines:[{...playable.lines[0],text:'模拟错误歌词'}],
    lookupMode:'metadata',matchedSong:{...track,durationMs:300000}});
  assert.equal((await final).lines[0].text,real);
  assert.deepEqual(visible,[real]);
  assert.equal(service.getPlayerState().positionMs,37000);
  assert.equal(count,2);
});

test('v5 cache cannot reopen a rejected recording even if its original search guess has a good length',async t=>{
  const service=temporaryService(t);
  service.cache.set(track,{songInfo:{...track,durationMs:238000},result:{
    ...playable,matchedSong:{...track,durationMs:305000},lines:[{start:0,end:305000,text:'模拟缓存错误歌词'}]
  }});
  t.mock.method(lyrics,'searchKugouSong',async()=>({best:null}));
  const fetch=t.mock.method(lyrics,'fetchLyrics',async()=>({...playable,matchedSong:{...track,durationMs:238000}}));
  const final=readyAfter(service);
  service._onBridgeState({type:'state',...timing,positionMs:37000,status:'paused'});
  assert.equal((await final).lines[0].text,real);
  assert.equal(fetch.mock.callCount(),1);
});

test('a singer that arrives late can invalidate the lyric without resetting the track or clock',async t=>{
  const service=temporaryService(t);
  t.mock.method(lyrics,'searchKugouSong',async()=>({best:null}));
  let count=0;
  t.mock.method(lyrics,'fetchLyrics',async(args)=>{
    count++;
    return {
      ...playable,
      matchedSong:{...track,artist:args.artist || '纸剪刀合唱团',durationMs:238000},
      lines:[{start:0,end:238000,text:args.artist ? real : '另一位歌手的模拟歌词'}],
    };
  });
  const first=readyAfter(service);
  service._onBridgeState({type:'state',...timing,artist:'',positionMs:37000,status:'paused'});
  assert.equal((await first).lines[0].text,'另一位歌手的模拟歌词');
  const revision=service.getPlayerState().trackRevision;
  const final=readyAfter(service);
  service._onBridgeState({type:'state',...timing,positionMs:37000,status:'paused'});
  assert.equal((await final).lines[0].text,real);
  assert.equal(count,2);
  assert.equal(service.getPlayerState().positionMs,37000);
  assert.equal(service.getPlayerState().trackRevision,revision);
});

test('a guessed 31 second duration cannot freeze a playing track at 31 seconds',async t=>{
  const service=temporaryService(t);
  t.mock.method(lyrics,'searchKugouSong',async()=>({best:{...track,durationMs:31000,hash:'a'}}));
  t.mock.method(lyrics,'fetchLyrics',async()=>({...playable,totalMs:31000,matchedSong:{...track,durationMs:31000}}));
  const ready=readyAfter(service);
  service._onBridgeState({type:'state',...timing,durationMs:0,positionMs:0,status:'playing'});
  await ready;
  const snapshot=service.getPlayerState(service.clock.anchorAt+45000);
  assert.deepEqual([snapshot.durationKnown,snapshot.durationMs,snapshot.positionMs],[false,31000,45000]);
  const {snapshotPosition}=require('../src/lyric-layout');
  assert.equal(snapshotPosition(snapshot,snapshot.positionSampledAt+200),45200);
  assert.equal(snapshotPosition({...snapshot,durationKnown:true},snapshot.positionSampledAt+200),31000);
});
