'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {createHash}=require('node:crypto');
const preview=require('../backend/preview-update');
const {Updater,ENDPOINT,getRelease}=require('../backend/verified-update');
const now=preview.artifact(2), next=preview.artifact(3);
const pe=Buffer.alloc(256);pe.write('MZ');pe.writeUInt32LE(64,60);pe.write('PE\0\0',64,'latin1');pe.writeUInt16LE(0x14c,68);
const hash=createHash('sha256').update(pe).digest('hex');
const release=()=>({draft:false,prerelease:true,tag_name:next.tag,html_url:next.page,assets:[
 {name:next.name,state:'uploaded',browser_download_url:next.url,size:pe.length,digest:'sha256:'+hash}
]});
const wait=()=>new Promise(resolve=>setImmediate(resolve));
async function setup(t,opt={}) {
 const dir=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'fici-preview-update-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const raw=release(), urls=[], mark=[], open=[], copy=[], quit=[];
 const get=async (url,options)=>{
  assert.equal(options.credentials,'omit');assert.equal(options.redirect,'manual');
  urls.push(url);
  if(url===next.api)return opt.missing?new Response('not found',{status:404}):new Response(JSON.stringify(raw),{headers:{'content-type':'application/json'}});
  assert.equal(url,next.url,'the Preview must never fetch a stable endpoint, earlier tag or foreign asset');
  if(opt.onDownload)await opt.onDownload();
  return new Response(pe,{headers:{'content-type':'application/octet-stream','content-length':String(pe.length)}});
 };
 const appOptions={current:now.version,installed:true,get,cache:path.join(dir,'preview-cache'),
  mark:async(p,r)=>mark.push([p,r.tag]),open:p=>{open.push(p);return opt.shell ? opt.shell() : 'Not accepted';},
  copyFolder:p=>copy.push(p),quit:()=>quit.push(true),now:()=>100000,previewChannel:true,handoffMs:12};
 return {app:new Updater(appOptions),appOptions,urls,mark,open,copy,quit,raw};
}

test('fixed next-tag Preview accepts only its exact uploaded asset, and stable ignores it',()=>{
 assert.equal(now.version,'1.0.16');assert.equal(next.version,'1.0.17');
 assert.equal(preview.nextArtifact(now.version).api,'https://api.github.com/repos/wadsxafc/lyrics-flowing/releases/tags/v1.0.15-preview.3');
 assert.notEqual(next.api,ENDPOINT);
 assert.equal(preview.decode(release(),next).hash,hash);
 assert.throws(()=>getRelease(release(),'1.0.15'));
 for(const mutate of [
  r=>r.draft=true,r=>r.prerelease=false,r=>r.tag_name=now.tag,
  r=>r.tag_name=preview.artifact(4).tag,r=>r.html_url='https://github.com/other/repo/releases/tag/'+next.tag,
  r=>r.assets.push({...r.assets[0]}),r=>r.assets[0].state='open',
  r=>r.assets[0].name='FloatingLyrics-1.0.17-win64-Setup.exe',
  r=>r.assets[0].browser_download_url=now.url,r=>r.assets[0].browser_download_url='https://example.com/x.exe',
  r=>r.assets[0].size=-1,r=>r.assets[0].digest='short'
 ]){const raw=release();mutate(raw);assert.throws(()=>preview.decode(raw,next));}
});
test('Preview install eligibility requires the exact per-user program, profile and new receipt',()=>{
 const p='C:\\Users\\Fixture\\AppData\\Local', c='a'.repeat(40), f='wadsxafc/lyrics-flowing/windows-preview-x64';
 const info={commit:c,channel:'manual-preview',previewRevision:2,previewTag:now.tag,
  previewInstallVersion:now.version,previewUpdater:'github-preview-tags-v1',
  version:'1.0.15',arch:'win32-x64',source:null,source_ref:null};
 const ini='[Package]\r\nCommit='+c+'\r\nFamily='+f+'\r\nVersion='+now.version+'\r\n';
 const good={platform:'win32',arch:'x64',packaged:true,exe:p+'\\Programs\\FloatingLyrics-Preview\\engine\\FloatingLyrics.exe',
  local:p,userData:p+'\\FloatingLyrics-Preview',appVersion:'1.0.15',info,ini};
 assert.equal(preview.installed(good).revision,2);
 for(const override of [{packaged:false},{arch:'arm64'},{exe:p+'\\Programs\\FloatingLyrics\\engine\\FloatingLyrics.exe'},
  {userData:p+'\\FloatingLyrics-Branch-20261219'},{ini:ini.replace(f,'wadsxafc/lyrics-flowing/windows-x64')},
  {ini:ini+'Commit='+c+'\r\n'},{info:{...info,previewRevision:1}},
  {info:{...info,source:'https://github.com/wadsxafc/lyrics-flowing'}},{info:{...info,previewInstallVersion:'1.0.15'}}]){
  assert.equal(preview.installed({...good,...override}),null);
 }
});
test('no known next Preview is not a request to stable or to an earlier Preview',async t=>{
 const f=await setup(t,{missing:true});
 assert.equal(await f.app.check(),true);assert.equal(f.app.state.phase,'current');
 assert.equal(f.app.ready,null);assert.deepEqual(f.urls,[next.api]);
});
test('Preview opens only after user action; pending Shell preserves app, copied folder and internet mark',async t=>{
 let acknowledge;const pending=new Promise(resolve=>{acknowledge=resolve;});
 const f=await setup(t,{shell:()=>pending});
 assert.equal(await f.app.check(),true);assert.equal(f.app.state.phase,'ready');
 const file=f.app.ready.target;
 assert.equal(path.basename(file),next.name);assert.deepEqual(f.open,[]);assert.deepEqual(f.quit,[]);
 assert.deepEqual(f.urls,[next.api,next.url]);
 assert.equal(await f.app.install(),false);assert.equal(f.app.state.phase,'shell-pending');
 assert.equal(await f.app.cancel(),undefined);assert.equal(await f.app.check(),false);
 assert.equal(await f.app.copyVerifiedFolder(),true);
 assert.deepEqual(f.copy,[path.dirname(file)]);assert.deepEqual(f.mark.map(x=>x[1]),[next.tag,next.tag,next.tag]);
 acknowledge('');await wait();
 assert.equal(f.app.state.phase,'shell-late');assert.deepEqual(f.quit,[]);assert.deepEqual(f.open,[file]);
 f.raw.prerelease=false;
 assert.equal(await f.app.copyVerifiedFolder(),false);
 assert.deepEqual(f.copy,[path.dirname(file)]);assert.deepEqual(f.quit,[]);
});
test('a cached Preview retains its distinct name on restart and is not eligible to the stable reader',async t=>{
 const f=await setup(t);await f.app.check();
 const target=f.app.ready.target;
 const opt={...f.appOptions,lastChecked:99999,get:async()=>{throw Error('offline');}};
 const stable=new Updater({...opt,previewChannel:false});
 await stable.startup();assert.equal(stable.ready,null);
 assert.equal((await fs.stat(target)).isFile(),true,'stable must not delete preview-owned assets');
 const restarted=new Updater(opt);
 await restarted.startup();assert.equal(restarted.ready.release.name,next.name);
 assert.equal(await restarted.install(),false);assert.deepEqual(f.open,[]);
});
test('cancel removes the incomplete payload, leaves current Preview running and never hands off',async t=>{
 let seen,finish;
 const started=new Promise(resolve=>{seen=resolve;});
 const f=await setup(t,{onDownload:()=>new Promise(resolve=>{finish=resolve;seen();})});
 const checking=f.app.check();await started;f.app.cancel();finish();
 assert.equal(await checking,false);assert.equal(f.app.state.phase,'idle');
 assert.equal(f.app.ready,null);assert.deepEqual(f.open,[]);assert.deepEqual(f.quit,[]);
 const files=await fs.readdir(f.appOptions.cache,{recursive:true});
 assert.equal(files.some(x=>String(x).endsWith('.exe')||String(x).endsWith('.tmp')),false);
});
