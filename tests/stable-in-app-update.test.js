'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {PassThrough}=require('node:stream');
const {EventEmitter}=require('node:events');
const {createHash}=require('node:crypto');
const {Updater,ORIGIN,ENDPOINT}=require('../backend/verified-update');
const {stablePrompt}=require('../backend/stable-update-prompt');
const {stableInstaller,FORMAT,runtime,helper,iniText,pythonDiagnostic}=require('../backend/stable-installer');
const c='a'.repeat(40),next='b'.repeat(40),token='c'.repeat(32),family='wadsxafc/lyrics-flowing/windows-x64';
const sha=d=>createHash('sha256').update(d).digest('hex');
const pe=Buffer.alloc(192);pe.write('MZ');pe.writeUInt32LE(128,60);pe.writeUInt32LE(0x4550,128);pe.writeUInt16LE(0x14c,132);
const wait=()=>new Promise(r=>setImmediate(r));
const notYet=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
function release(v='1.0.16'){
  const name='FloatingLyrics-'+v+'-win64-Setup.exe';
  return {version:v,name,url:ORIGIN+'/releases/download/v'+v+'/'+name,hash:sha(pe),size:pe.length};
}
function response(r){
  return new Response(JSON.stringify({draft:false,prerelease:false,tag_name:'v'+r.version,
    html_url:ORIGIN+'/releases/tag/v'+r.version,assets:[{name:r.name,browser_download_url:r.url,state:'uploaded',
     size:r.size,digest:'sha256:'+r.hash}]}),{headers:{'content-type':'application/json'}});
}
async function temp(t){
  const p=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'fici-in-app-update-'));
  t.after(()=>fs.rm(p,{recursive:true,force:true}));return p;
}
async function setup(t,{lastChecked=0,enabled=true,gate,driver,clock=()=>1_000_000}={}) {
  const p=await temp(t);
  const stats={meta:0,asset:0,mark:0,native:0,oldShell:0,quit:0,dismissals:[]};
  let stable=release();
  const opts={current:'1.0.15',installed:true,cache:path.join(p,'cache'),lastChecked,enabled,now:clock,
    get:async url=>{
      if(url===ENDPOINT){stats.meta++;return response(stable);}
      assert.equal(url,stable.url);stats.asset++;
      if(gate)await gate;
      return new Response(pe,{headers:{'content-type':'application/octet-stream','content-length':String(pe.length)}});
    },
    mark:async()=>{stats.mark++;},
    open:()=>{stats.oldShell++;return '';},quit:()=>{stats.quit++;},
    installDriver:async(...args)=>{stats.native++;return driver?.(...args);},
  };
  return {u:new Updater(opts),opts,stats,setRelease:v=>{stable=release(v);}};
}
test('launch checks first, downloads/marks before the only two-button popup; Later persists without invoking a runner',async t=>{
  const blocked=notYet();
  const f=await setup(t,{lastChecked:900_000,gate:blocked.promise});
  const rows=[];
  const attach=opts=>stablePrompt({updater:f.u,saveDismissed:v=>f.stats.dismissals.push(v),show:async dialog=>{
    rows.push(dialog);return {response:1};
  },...opts});
  let p=attach();
  assert.equal(p.item().label,'检查更新');
  assert.equal('submenu' in p.item(),false);
  const check=f.u.startup(45000);
  while(f.stats.asset===0)await wait();
  assert.deepEqual(rows,[],'The metadata alone is not enough to interrupt the user');
  blocked.resolve();await check;await wait();
  assert.deepEqual(rows[0].buttons,['立即更新','稍后']);
  assert.equal(rows[0].cancelId,1);assert.equal(rows.length,1);
  assert.deepEqual(f.stats.dismissals,['1.0.16']);
  assert.equal(f.stats.mark,1);assert.equal(f.stats.native,0);assert.equal(f.stats.quit,0);
  p.dispose();
  const sameApp=new Updater({...f.opts,lastChecked:999_999});
  p=attach({updater:sameApp,dismissed:'1.0.16'});
  await sameApp.startup(45000);await wait();
  assert.equal(f.stats.meta,1);assert.equal(rows.length,1,'Do not nag on reopen after Later');
  await p.check();
  assert.equal(rows.length,2,'Deliberately selecting Check may show the dismissed update again');
  assert.equal(f.stats.native,0);
});
test('invisible/minimized window is not interrupted; restored pending ready version prompts once',async t=>{
  const f=await setup(t);
  let visible=false,dialogs=0;
  const p=stablePrompt({updater:f.u,visible:()=>visible,show:async()=>{dialogs++;return {response:1};}});
  await f.u.startup(45000);await wait();
  assert.equal(dialogs,0);visible=true;
  await p.showReady();await p.showReady();
  assert.equal(dialogs,1);assert.equal(f.stats.quit,0);
});
test('recent check throttles automatic startup; auto opt-out survives and manual Check still works',async t=>{
  const f=await setup(t,{lastChecked:999_990});
  await f.u.startup(45000);
  assert.equal(f.stats.meta,0);
  const off=new Updater({...f.opts,lastChecked:0,enabled:false});
  let dialogs=0;
  const p=stablePrompt({updater:off,show:async()=>{dialogs++;return {response:1};}});
  await off.startup(45000);
  assert.equal(f.stats.meta,0);assert.equal(dialogs,0);
  await p.check();assert.equal(f.stats.meta,1);assert.equal(dialogs,1);
  assert.equal(f.stats.quit,0);
});
test('approved prompt binds exact cached update; replacement before install never starts anything',async t=>{
  const f=await setup(t);
  let dialogs=0;
  stablePrompt({updater:f.u,show:async()=>{dialogs++;f.setRelease('1.0.17');return {response:0};}});
  await f.u.startup(45000);
  while(f.u.installing)await wait();
  assert.equal(dialogs,1);assert.equal(f.stats.meta,2);
  assert.equal(f.stats.native,0);assert.equal(f.stats.oldShell,0);assert.equal(f.stats.quit,0);
});
test('positive consent has no second app popup; opening or preparing installer cannot close running app',async t=>{
  const begun=notYet(),ready=notYet(),done=notYet();
  let order=[];
  const f=await setup(t,{driver:async(_r,callbacks)=>{
    callbacks.state('installer-preparing');begun.resolve();
    if(await ready.promise){
      assert.equal(callbacks.releaseLock(()=>order.push('verified installer stage grant')),true);
    }
    done.resolve();
  }});
  let dialogs=0;
  stablePrompt({updater:f.u,show:async()=>{dialogs++;return {response:0};}});
  await f.u.startup(45000);await begun.promise;
  assert.equal(f.stats.quit,0);assert.equal(f.stats.oldShell,0);
  assert.equal(f.u.state.phase,'installer-preparing');assert.equal(dialogs,1);
  ready.resolve(true);await done.promise;await wait();
  assert.deepEqual(order,['verified installer stage grant']);assert.equal(f.stats.quit,1);
  assert.equal(dialogs,1);
});
test('native decline/timeout plus caller stop leave app running and cannot grant a stale request',async t=>{
  const f=await setup(t,{driver:async(_r,callbacks)=>{callbacks.state('shell-pending');}});
  await f.u.check();assert.equal(await f.u.install(),false);
  assert.equal(f.stats.quit,0);assert.equal(f.u.state.phase,'shell-error');assert.ok(f.u.canInstall);
  f.u.installDriver=async(_r,callbacks)=>{f.u.stop();assert.equal(callbacks.releaseLock(()=>assert.fail('stale grant')),false);};
  assert.equal(await f.u.install(),false);assert.equal(f.stats.quit,0);
});

async function installedTree(t){
  const local=await temp(t),root=path.join(local,'Programs','FloatingLyrics'),engine=path.join(root,'engine');
  const app=path.join(engine,'resources','app'), py=path.join(app,'runtime','python'),be=path.join(app,'backend');
  await fs.mkdir(py,{recursive:true});await fs.mkdir(be);
  const files={'FloatingLyrics.exe':sha('launcher')};
  for(const leaf of runtime){
    await fs.writeFile(path.join(py,leaf),leaf);
    files['engine/resources/app/runtime/python/'+leaf]=sha(leaf);
  }
  await fs.writeFile(path.join(be,helper),helper);
  files['engine/resources/app/backend/'+helper]=sha(helper);
  const manifest=JSON.stringify({family,sourceCommit:c,files});
  await fs.writeFile(path.join(root,'.fici-program-files.json'),manifest);
  const line='[Package]\r\nCommit='+c+'\r\nFamily='+family+'\r\nVersion=1.0.15\r\nPayloadSHA='+sha(manifest)+'\r\n';
  await fs.writeFile(path.join(root,'.fici-install.ini'),Buffer.concat([Buffer.from([0xff,0xfe]),Buffer.from(line,'utf16le')]));
  const rel=release();
  const pkg=path.join(local,'FloatingLyrics-UpdateCache','v'+rel.version+'-'+rel.hash,rel.name);
  await fs.mkdir(path.dirname(pkg),{recursive:true});
  await fs.writeFile(pkg,pe);
  return {opts:{local,exe:path.join(engine,'FloatingLyrics.exe'),commit:c,current:'1.0.15',token:()=>token},ready:{release:rel,target:pkg},py};
}
test('real JS driver copies only hashed installed runtime and releases lock only for a matching durable Windows stage',async t=>{
  const f=await installedTree(t),emitter=new EventEmitter(),launched=notYet(),granted=notYet();
  emitter.stdout=new PassThrough();emitter.unref=()=>{};
  let tx;
  const run=stableInstaller({...f.opts,launch:(exe,argv,opts)=>{
    tx=path.dirname(exe);
    assert.equal(path.basename(exe),'python.exe');assert.equal(path.basename(argv.at(-1)),helper);
    assert.equal(opts.shell,false);assert.equal(opts.detached,true);
    launched.resolve();return emitter;
  }});
  const status=[];
  const result=run(f.ready,{state:s=>status.push(s),releaseLock:action=>{action();granted.resolve();return true;}});
  await launched.promise;
  emitter.stdout.write(JSON.stringify({format:FORMAT,token,stage:'windows-opened'})+'\n');
  await wait();
  await assert.rejects(fs.stat(path.join(tx,'proceed.ini')),{code:'ENOENT'});
  const s=iniText({Token:token,TargetVersion:'1.0.16',TargetCommit:next});
  await fs.writeFile(path.join(tx,'ready.ini'),Buffer.concat([Buffer.from([0xff,0xfe]),Buffer.from(s,'utf16le')]));
  emitter.stdout.write(JSON.stringify({format:FORMAT,token,stage:'ready',commit:next})+'\n');
  await granted.promise;
  const proof=await fs.readFile(path.join(tx,'proceed.ini'),'ascii');
  assert.match(proof,/TargetCommit=/);
  await assert.rejects(fs.stat(path.join(tx,'proceed-tmp.ini')),{code:'ENOENT'});
  emitter.emit('close',0);
  assert.equal(await result,true);assert.deepEqual(status,['installer-preparing']);
});
test('real JS driver refuses a tampered installed Python instead of falling back to direct setup launch',async t=>{
  const f=await installedTree(t);
  await fs.writeFile(path.join(f.py,'python.exe'),'changed');
  const run=stableInstaller({...f.opts,launch:()=>assert.fail('unverified native launch')});
  await assert.rejects(run(f.ready,{state:()=>{},releaseLock:()=>assert.fail('not ready')}),/modified/);
});


test('diagnostics strip raw stderr, account paths and arbitrary module names',()=>{
  const raw="Traceback C:\\Users\\private\\token.py: ModuleNotFoundError: No module named 'encodings'";
  assert.equal(pythonDiagnostic(raw), 'missing-module:encodings');
  assert.equal(pythonDiagnostic("No module named 'private_project'"), 'missing-module:other');
  assert.equal(pythonDiagnostic('no raw local path here'), 'other-python-stderr');
});
test('a detached runtime that dies before a Windows frame reports its real phase and cannot close the app',async t=>{
  const f=await installedTree(t);
  const child=new EventEmitter(),launched=notYet(),log=[];
  child.stdout=new PassThrough();child.stderr=new PassThrough();
  const run=stableInstaller({...f.opts,launch:()=>{launched.resolve();return child;},log:(...row)=>log.push(row)});
  const finished=run(f.ready,{state:()=>{},releaseLock:()=>assert.fail('no native readiness')});
  await launched.promise;await wait();
  child.emit('spawn');child.stderr.write("Runtime path private: No module named '_ctypes'\\n");
  child.emit('exit',1,null);child.emit('close',1);
  assert.equal(await finished,false);
  assert.deepEqual(log,[
    ['update-native-prepared','verified-runtime-and-request'],
    ['update-runner-process-created','copied-runtime-detached'],
    ['update-runner-native-exit',1],
    ['update-runner-bootstrap-class','missing-module:_ctypes'],
    ['update-runner-closed-without-grant','no-python-frame:1'],
  ]);
});
