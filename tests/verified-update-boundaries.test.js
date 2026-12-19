'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {createHash}=require('node:crypto');const {EventEmitter}=require('node:events');const {Readable}=require('node:stream');
const {stage,metadata,getRelease,redirects,ORIGIN,ENDPOINT,Updater}=require('../backend/verified-update');
const {chromeGet}=require('../backend/update-menu');
const {pruneProgramBackups,ini}=require('../backend/program-backups');
const {listOwned,discard}=require('../backend/update-cache');
const h=b=>createHash('sha256').update(b).digest('hex');
const exe=Buffer.alloc(320);exe.write('MZ');exe.writeUInt32LE(80,60);exe.writeUInt32LE(0x4550,80);exe.writeUInt16LE(0x14c,84);
function fixture(version='1.0.16'){const name='FloatingLyrics-'+version+'-win64-Setup.exe', url=ORIGIN+'/releases/download/v'+version+'/'+name;return {draft:false,prerelease:false,tag_name:'v'+version,html_url:ORIGIN+'/releases/tag/v'+version,assets:[{name,state:'uploaded',size:exe.length,digest:'sha256:'+h(exe),browser_download_url:url}]};}
async function temp(t){const tmp=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'floating-update-fixture-'));t.after(()=>fs.rm(tmp,{recursive:true,force:true}));return tmp;}
const body=()=>new Response(exe,{headers:{'Content-Type':'application/octet-stream'}});
const noop=()=>{};const none=()=>new AbortController().signal;

test('only exact https GitHub release CDN shape (not port, auth, backslash, fragment, encoded slash or sibling domain)',()=>{
  const base='https://release-assets.githubusercontent.com/github-production-release-asset/123/abc-def';
  assert.equal(redirects(base+'?sig=temporary'),true);
  for(const x of ['http://release-assets.githubusercontent.com/github-production-release-asset/123/x',base+'#x',base+'%2fother',base.replace('.com/','.com.evil.net/'),base.replace('.com/','.com:444/'),base.replace('https://','https://name@'),base.replace('/123/','/abc/'),'https://github.com/wadsxafc/lyrics-flowing/releases'])assert.equal(redirects(x),false,x);
  const raw=fixture();for(const name of ['../FloatingLyrics-1.0.16-win64-Setup.exe','FloatingLyrics-1.0.16-win64-Setup.exe:stream','FloatingLyrics-1.0.16-win64-Setup.exe\\bad']){const f=structuredClone(raw);f.assets[0].name=name;assert.throws(()=>getRelease(f,'1.0.15'));}
});
test('reject redirect on metadata; reject excessive body before parsing',async()=>{
  await assert.rejects(metadata(async()=>new Response(null,{status:302,headers:{location:ORIGIN}}),'1.0.15',none()));
  await assert.rejects(metadata(async()=>new Response('x'.repeat(262200),{headers:{'content-type':'application/json'}}),'1.0.15',none()),/过大/);
});
test('confirmed public CDN redirect downloads without forwarding API headers or credentials',async t=>{
  const dir=await temp(t),r=getRelease(fixture(),'1.0.15'),cdn='https://release-assets.githubusercontent.com/github-production-release-asset/248/abc-def?sig=tmp',called=[];
  const file=await stage(async(u,opts)=>{called.push(u);assert.equal(opts.credentials,'omit');assert.equal(opts.headers.Authorization,undefined);assert.equal(opts.headers['X-GitHub-Api-Version'],undefined);return u===r.url?new Response(null,{status:302,headers:{location:cdn}}):body();},path.join(dir,'cache'),r,none(),noop,async()=>{});
  assert.deepEqual(called,[r.url,cdn]);assert.deepEqual(await fs.readFile(file),exe);
});
test('cache ownership: live symlinks and outside hard links are not adopted or deleted',async t=>{
  const p=await temp(t),base=path.join(p,'cache'),r=getRelease(fixture(),'1.0.15');
  const file=await stage(async()=>body(),base,r,none(),noop,async()=>{});const outside=path.join(p,'personal');await fs.writeFile(outside,'my notes');
  await fs.unlink(file);try{await fs.link(outside,file);}catch(e){if(e.code==='EPERM'){t.skip('Hardlinks not available on this volume');return;}throw e;}
  await assert.rejects(stage(async()=>body(),base,r,none(),noop,async()=>{}));assert.equal(await fs.readFile(outside,'utf8'),'my notes');
  const plain=async d=>{assert.ok((await fs.lstat(d)).isDirectory());assert.equal(path.resolve(d),await fs.realpath(d));};
  await discard(base,(await listOwned(base,plain))[0],plain);assert.equal(await fs.readFile(outside,'utf8'),'my notes');
});
test('resume goes ready offline from complete owned file, never from a partial; final user handoff still checks server',async t=>{
  const p=await temp(t),base=path.join(p,'cache'),r=getRelease(fixture(),'1.0.15');const file=await stage(async()=>body(),base,r,none(),noop,async()=>{});
  let queries=0,opens=0;const opt={current:'1.0.15',installed:true,get:async()=>{queries++;throw Error('offline');},cache:base,open:()=>{opens++;},mark:async()=>{},quit:noop,enabled:true,lastChecked:1000,now:()=>2000};
  const a=new Updater(opt);await a.startup();assert.equal(a.state.phase,'ready');assert.equal(queries,0);assert.equal(await a.install(),false);assert.equal(queries,1);assert.equal(opens,0);
  await fs.rename(file,path.join(path.dirname(file),'partial-11111111-2222-3333-4444-555555555555.tmp'));const b=new Updater(opt);await b.startup();assert.equal(b.ready,null);
});
test('on successful fetch of newer release, retain unknown files but only one ready installer',async t=>{
  const p=await temp(t),base=path.join(p,'cache');let raw=fixture();let now=1;let reads=0;
  const a=new Updater({current:'1.0.15',installed:true,get:async u=>{if(u===ENDPOINT){reads++;return new Response(JSON.stringify(raw),{headers:{'content-type':'application/json'}});}return body();},cache:base,open:noop,mark:async()=>{},quit:noop,now:()=>now++});
  await a.check();const before=a.ready.target;const extra=path.join(path.dirname(before),'my-notes.txt');await fs.writeFile(extra,'keep');
  raw=fixture('1.0.17');await a.check();await assert.rejects(fs.stat(before),{code:'ENOENT'});assert.equal(await fs.readFile(extra,'utf8'),'keep');
  assert.equal((await fs.readdir(base,{recursive:true})).filter(x=>x.endsWith('Setup.exe')).length,1);assert.equal(reads,2);
});
test('real Electron API adapter never follows a redirect itself, persists cookies, or reuses a browsing login',async()=>{
  class Req extends EventEmitter{constructor(o){super();this.opts=o;this.h={};}setHeader(k,v){this.h[k]=v;}end(){queueMicrotask(()=>this.emit('redirect',302,'GET','https://release-assets.githubusercontent.com/github-production-release-asset/123/abc',{}));}abort(){this.emit('abort');}}
  const special={};let req;const get=chromeGet({request:o=>req=new Req(o)},special);
  const r=await get(ENDPOINT,{headers:{accept:'application/json'},signal:none()});assert.equal(r.status,302);assert.equal(req.opts.session,special);assert.equal(req.opts.useSessionCookies,false);assert.equal(req.opts.redirect,'manual');assert.equal(req.opts.credentials,'omit');assert.equal(req.opts.referrerPolicy,'no-referrer');
  const ordinary=chromeGet({request:o=>{const q=new Req(o);q.end=()=>queueMicrotask(()=>{const res=Readable.from([Buffer.from('good')]);Object.assign(res,{statusCode:200,headers:{'content-type':['application/json']}});q.emit('response',res);});return q;}},special);
  const response=await ordinary(ENDPOINT,{headers:{},signal:none()});let result='';for await(const b of response.body)result+=Buffer.from(b).toString('utf8');assert.equal(result,'good');
});
test('old backups: only unchanged distribution bytes from confirmed managed backup, not newest/unknown/orphan',async t=>{
  const programs=await temp(t),name='engine/library.dll',bytes=Buffer.alloc(160*1024,42),wrong=Buffer.from(bytes);wrong[0]^=1;const sha='e0f064b61adfe3f64a79f99a3fa0a838806d6200';
  const live=path.join(programs,'FloatingLyrics');await fs.mkdir(live);
  const own={family:'wadsxafc/lyrics-flowing/windows-x64',sourceCommit:'e'.repeat(40),files:{[name]:h(bytes),'engine/mine.dll':h(bytes),'../../private.dll':h(bytes)}};
  const literal=JSON.stringify(own);await fs.writeFile(path.join(live,'.fici-program-files.json'),literal);
  await fs.writeFile(path.join(live,'.fici-install.ini'),'[Package]\nCommit='+own.sourceCommit+'\nFamily='+own.family+'\nVersion=1.0.17\nPayloadSHA='+h(literal)+'\n');
  const tags=['FloatingLyrics.previous-for-1.0.15','FloatingLyrics.previous-for-1.0.17','FloatingLyrics.saved-55-11','FloatingLyrics.previous-for-1.0.16'];let i=0;
  for(const n of tags){const d=path.join(programs,n);await fs.mkdir(path.join(d,'engine'),{recursive:true});await fs.writeFile(path.join(d,name),bytes);await fs.writeFile(path.join(d,'engine','mine.dll'),wrong);await fs.writeFile(path.join(d,'notes.lrc'),'keep');await fs.writeFile(path.join(d,'.fici-install.ini'),'[Package]\nCommit='+(i===3?'b'.repeat(40):sha)+'\n');await fs.writeFile(path.join(d,'build-info.json'),JSON.stringify({commit:sha,upstream:ORIGIN}));i++;}
  await pruneProgramBackups({programs,current:'1.0.17'});await assert.rejects(fs.stat(path.join(programs,tags[0],name)),{code:'ENOENT'});
  for(const n of tags){assert.equal(await fs.readFile(path.join(programs,n,'notes.lrc'),'utf8'),'keep');assert.deepEqual(await fs.readFile(path.join(programs,n,'engine','mine.dll')),wrong);}
  for(const n of tags.slice(1))assert.deepEqual(await fs.readFile(path.join(programs,n,name)),bytes);
  await fs.rename(path.join(programs,tags[1]),path.join(programs,'manual-backup'));await fs.writeFile(path.join(programs,tags[0],name),bytes);
  await pruneProgramBackups({programs,current:'1.0.18'});assert.deepEqual(await fs.readFile(path.join(programs,tags[0],name)),bytes);
});
