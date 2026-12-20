'use strict';
// Independent, offline contract against the actual updater JS. Never runs an EXE or contacts any host.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs/promises'), path = require('node:path'), os = require('node:os');
const {createHash} = require('node:crypto');
const u = require(process.env.FLOATING_UPDATE_MODULE || '../backend/verified-update.js');
const old='1.0.15', newer='1.0.16', expectedOrigin='https://github.com/wadsxafc/lyrics-flowing';
const pe = Buffer.alloc(256); pe.write('MZ'); pe.writeUInt32LE(64,60); pe.write('PE\0\0',64,'latin1'); pe.writeUInt16LE(0x014c,68);
const digest=b=>createHash('sha256').update(b).digest('hex');
function rel(version=newer,buf=pe) {
 const name='FloatingLyrics-'+version+'-win64-Setup.exe',tag='v'+version;
 return {draft:false,prerelease:false,tag_name:tag,html_url:expectedOrigin+'/releases/tag/'+tag, assets:[{name,state:'uploaded',size:buf.length,digest:'sha256:'+digest(buf),browser_download_url:expectedOrigin+'/releases/download/'+tag+'/'+name}]};
}
function clone(x) { return JSON.parse(JSON.stringify(x)); }
function offline(raw,bytes=pe,opts={}) {
 const stats={meta:0,data:0,open:0,quit:0,marked:[]};
 const get=async (url,options)=>{
   assert.equal(options.redirect,'manual'); assert.equal(options.credentials,'omit'); assert.ok(!options.headers.Authorization);
   if(url===u.ENDPOINT){stats.meta++;if(opts.offline)throw Error('fixture offline');if(opts.rate)return new Response('no',{status:429});if(opts.delay)await new Promise(r=>setTimeout(r,10));return new Response(JSON.stringify(raw),{headers:{'content-type':'application/json'}});}
   assert.equal(url,raw.assets[0].browser_download_url);
   stats.data++;
   if(opts.redirect)return new Response(null,{status:302,headers:{location:opts.redirect}});
   return new Response(bytes,{headers:{'content-type':opts.type||'application/octet-stream',...(opts.length!==undefined?{'content-length':String(opts.length)}:{})}});
 };
 return {stats,get};
}
async function setup(t, options={}) {
 const dir=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'lyrics-independent-qa-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const raw=rel(), net=offline(raw, options.bytes||pe, options); const states=[];
 const opts={current:old, installed:options.installed!==false, get:net.get,cache:path.join(dir,'cache'),mark:async(p)=>{net.stats.marked.push(p); if(options.noMark)throw Error('mark denied');},open:async()=>{net.stats.open++;return options.denyOpen?'Windows cancelled':'';}, quit:()=>net.stats.quit++,now:()=>1000000,enabled:options.enabled!==false};
 const app=new u.Updater(opts);app.on('state',s=>states.push(s.phase));
 return {dir,raw,app,states,stats:net.stats};
}
test('stable release, strictly numeric versions and canonical official asset only',()=>{
 assert.equal(u.ORIGIN,expectedOrigin);assert.equal(u.ENDPOINT,'https://api.github.com/repos/wadsxafc/lyrics-flowing/releases/latest');
 assert.equal(u.getRelease(rel('1.0.14'),'1.0.9').update,true);for(const v of ['1.0.16','1.0.30'])assert.equal(u.getRelease(rel('1.0.16'),v).update,false);
 const mut=[
 r=>{r.draft=true},r=>{r.prerelease=true},r=>{r.tag_name='v1.0.16-beta.1'},r=>{r.html_url='https://github.com/example/example/releases/tag/v1.0.16'},
 r=>{r.assets=[]},r=>{r.assets.push(clone(r.assets[0]))},r=>{r.assets[0].name='FloatingLyrics-1.0.16-arm64.zip'},
 r=>{delete r.assets[0].digest},r=>{r.assets[0].size=0},r=>{r.assets[0].state='open'},
 r=>{r.assets[0].browser_download_url='https://github.com/example/example/releases/download/v1.0.16/file.exe'}];
 for(const m of mut){const r=rel();m(r);assert.throws(()=>u.getRelease(r,old));}
});
test('eligibility: outside install root, unmarked, unpackaged, unsupported OS/arch all leave portable app intact',()=>{
 const local='C:\\Users\\qa\\AppData\\Local', exe=local+'\\Programs\\FloatingLyrics\\engine\\FloatingLyrics.exe', rev='a'.repeat(40);
 const yes=['win32','x64',true,exe,local,rev,true,rev];assert.equal(u.managedInstall(...yes),true);
 for(const [i,val] of [[0,'darwin'],[1,'arm64'],[2,false],[3,'D:\\Portable\\FloatingLyrics.exe'],[4,''],[6,false],[7,'b'.repeat(40)]]){const a=[...yes];a[i]=val;assert.equal(u.managedInstall(...a),false);}
});
test('two concurrent checks use one download; no executable invoked before explicit opt-in; two clicks trigger one shell handoff',async t=>{
 const f=await setup(t,{delay:true}); const p=f.app.check(), q=f.app.check();assert.equal(p,q);
 assert.equal(await p,true);assert.equal(f.app.state.phase,'ready');assert.equal(f.stats.meta,1);assert.equal(f.stats.data,1);assert.equal(f.stats.open,0);assert.equal(f.stats.quit,0);
 assert.deepEqual(await Promise.all([f.app.install(),f.app.install()]),[true,false]);assert.equal(f.stats.meta,2);assert.equal(f.stats.open,1);assert.equal(f.stats.quit,1);
});
test('offlined, rate-limited, wrong length/type/digest or disallowed redirect: no install and no app exit',async t=>{
 for(const mode of [{offline:true},{rate:true},{length:999},{type:'text/html'},{bytes:Buffer.alloc(pe.length,1)},{bytes:pe.subarray(0,100)},{redirect:'https://example.org/file.exe'},{noMark:true}]){
  const f=await setup(t,mode);assert.equal(await f.app.check(),false,JSON.stringify(Object.keys(mode)));assert.equal(f.app.state.phase,'error');assert.equal(await f.app.install(),false);assert.equal(f.stats.open,0);assert.equal(f.stats.quit,0);
  const names=await fs.readdir(f.dir,{recursive:true});assert.equal(names.filter(s=>String(s).endsWith('.exe')||String(s).endsWith('.tmp')).length,0,'no incomplete launchable package');
 }
});
test('disabled auto, portable or source launch: do not contact network from the app',async t=>{
 for(const mode of [{enabled:false},{installed:false}]){
  const f=await setup(t,mode);await f.app.tick();assert.equal(f.stats.meta,0);if(mode.installed===false){assert.equal(await f.app.check(),false);assert.equal(f.stats.meta,0);}
 }
});
test('changed release/hash or bytes after prefetch: decline at action time without quit',async t=>{
 const moved=await setup(t);assert.equal(await moved.app.check(),true);moved.raw.assets[0].digest='sha256:'+'a'.repeat(64);
 assert.equal(await moved.app.install(),false);assert.equal(moved.stats.open,0);assert.equal(moved.stats.quit,0);
 const disk=await setup(t);assert.equal(await disk.app.check(),true);
 await fs.writeFile(disk.app.ready.target,Buffer.alloc(pe.length,1));assert.equal(await disk.app.install(),false);assert.equal(disk.stats.open,0);assert.equal(disk.stats.quit,0);
});
test('user cancels OS handoff: app keeps running',async t=>{
 const f=await setup(t,{denyOpen:true});assert.equal(await f.app.check(),true);assert.equal(await f.app.install(),false);assert.equal(f.stats.open,1);assert.equal(f.stats.quit,0);
});
test('withdrawn stable / redownload: disabled or same, no auto-run; fully verified output could be reused',async t=>{
 const f=await setup(t);assert.equal(await f.app.check(),true);assert.equal(await f.app.check(),true);assert.equal(f.stats.data,1);f.raw.draft=true;assert.equal(await f.app.install(),false);assert.equal(f.stats.open,0);assert.equal(f.stats.quit,0);
});

test('updater recovers a damaged own cached package without manual folder cleanup',async t=>{
 const f=await setup(t);assert.equal(await f.app.check(),true);
 const target=f.app.ready.target;await fs.writeFile(target,Buffer.alloc(pe.length,3));
 assert.equal(await f.app.install(),false,'do not launch damaged bytes');assert.equal(f.stats.open,0);
 assert.equal(await f.app.check(),true,'must be able to redownload the good release despite cached damage');
 assert.equal(f.stats.data,2,'user should never need to clean the cache manually');
 assert.deepEqual(await fs.readFile(f.app.ready.target),pe);assert.equal(f.stats.quit,0);
});

const later=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
const nextTurn=()=>new Promise(resolve=>setImmediate(resolve));

test('Shell failure retains installer; Explorer action revalidates without execution',async t=>{
 const f=await setup(t);const shown=[];
 f.app.open=()=>{f.stats.open++;throw Error('Access denied');};
 f.app.revealFile=p=>shown.push(p);
 await f.app.check();const target=f.app.ready.target;
 assert.equal(await f.app.reveal(),false,'do not expose fallback before a handoff failure');
 assert.equal(await f.app.install(),false);assert.equal(f.app.state.phase,'shell-error');
 assert.equal(f.stats.quit,0);assert.equal(f.app.ready.target,target);assert.deepEqual(await fs.readFile(target),pe);
 assert.deepEqual(await Promise.all([f.app.reveal(),f.app.reveal()]),[true,false]);
 assert.deepEqual(shown,[target]);assert.equal(f.stats.open,1);assert.equal(f.stats.meta,3);assert.equal(f.stats.data,1);
 assert.equal(f.stats.marked.at(-1),target);assert.equal(f.app.state.phase,'folder-shown');
 f.raw.draft=true;
 assert.equal(await f.app.reveal(),false);assert.deepEqual(shown,[target]);assert.equal(f.app.ready,null);
 assert.equal(f.stats.quit,0);
});

test('Shell timeout never retries or quits late, but offers an explicitly verified Explorer location',async t=>{
 const f=await setup(t);const open=later();
 f.app.handoffMs=10;
 f.app.open=()=>{f.stats.open++;return open.promise;};
 let shown=0;f.app.revealFile=()=>shown++;
 await f.app.check();
 assert.deepEqual(await Promise.all([f.app.install(),f.app.install()]),[false,false]);
 assert.equal(f.app.state.phase,'shell-pending');assert.equal(f.stats.open,1);
 assert.equal(await f.app.install(),false);
 assert.equal(await f.app.check(),false,'do not rotate cache while Windows may use the installer');
 assert.equal(shown,0);assert.equal(await f.app.reveal(),true);assert.equal(shown,1);
 assert.equal(f.app.state.phase,'shell-pending');
 open.resolve('');await nextTurn();
 assert.equal(f.app.state.phase,'shell-late');assert.equal(f.stats.quit,0);
 assert.equal(await f.app.install(),false,'an acknowledged late request may still be open');
});

test('verified folder text can be copied without Shell even while the initial open is pending',async t=>{
 const f=await setup(t);const open=later();const folderText=[];
 f.app.handoffMs=10;
 f.app.open=()=>{f.stats.open++;return open.promise;};
 f.app.revealFile=()=>assert.fail('copy must not use Explorer or the Shell handoff');
 f.app.copyFolder=p=>folderText.push(p);
 await f.app.check();const target=f.app.ready.target;
 assert.equal(await f.app.copyVerifiedFolder(),false,'no fallback until a genuine OS handoff issue');
 assert.equal(await f.app.install(),false);assert.equal(f.app.state.phase,'shell-pending');
 assert.deepEqual(folderText,[]);assert.equal(await f.app.copyVerifiedFolder(),true);
 assert.deepEqual(folderText,[path.dirname(target)],'clipboard gets only the directory, not executable text');
 assert.equal(f.stats.meta,3);assert.equal(f.stats.data,1);
 assert.equal(f.stats.marked.at(-1),target);assert.equal(f.stats.marked.length,3);
 assert.equal(f.app.state.phase,'shell-pending');assert.equal(f.app.state.folderCopied,true);
 assert.equal(f.stats.open,1);assert.equal(f.stats.quit,0);
 assert.equal(await f.app.install(),false,'do not retry a possibly live handoff');
 open.resolve('');await nextTurn();
 assert.equal(f.app.state.phase,'shell-late');assert.equal(f.stats.quit,0);
});

test('withheld, altered, or unmarked packages do not yield a clipboard location',async t=>{
 for(const failure of ['withdrawn','changed bytes','missing zone']){
  const f=await setup(t,{denyOpen:true});const copies=[];
  f.app.copyFolder=p=>copies.push(p);await f.app.check();assert.equal(await f.app.install(),false);
  if(failure==='withdrawn')f.raw.draft=true;
  else if(failure==='changed bytes')await fs.writeFile(f.app.ready.target,Buffer.alloc(pe.length,1));
  else f.app.mark=async()=>{throw Error('zone cannot be written');};
  assert.equal(await f.app.copyVerifiedFolder(),false);assert.deepEqual(copies,[]);
  assert.equal(f.stats.open,1);assert.equal(f.stats.quit,0);
 }
});

test('late negative acknowledgement enables deliberate retry, with fresh metadata and OS marking',async t=>{
 const f=await setup(t);const open=later();
 f.app.handoffMs=10;
 f.app.open=()=>{f.stats.open++;return f.stats.open===1?open.promise:'';};
 await f.app.check();assert.equal(await f.app.install(),false);
 open.reject(Error('shell rejected'));await nextTurn();
 assert.equal(f.app.state.phase,'shell-error');assert.equal(f.stats.quit,0);
 assert.equal(await f.app.install(),true);
 assert.equal(f.stats.open,2);assert.equal(f.stats.meta,3);assert.equal(f.stats.quit,1);
 assert.equal(f.stats.marked.length,3);
});

test('nonempty, null and undefined results are not confirmed handoffs; changed metadata or mark failure cannot reveal',async t=>{
 for(const response of ['No file',null,undefined]){
  const f=await setup(t);let shown=0;
  f.app.open=()=>{f.stats.open++;return response;};f.app.revealFile=()=>shown++;
  await f.app.check();assert.equal(await f.app.install(),false);assert.equal(f.stats.quit,0);
  if(response===null)f.raw.assets[0].digest='sha256:'+'c'.repeat(64);
  else f.app.mark=async()=>{throw Error('mark denied');};
  assert.equal(await f.app.reveal(),false);assert.equal(shown,0);assert.equal(f.stats.open,1);
 }
});

test('disposing during a pending native open never schedules app exit',async t=>{
 const f=await setup(t);const opened=later(),open=later();
 f.app.open=()=>{opened.resolve();return open.promise;};
 await f.app.check();const installing=f.app.install();
 await opened.promise;f.app.stop();open.resolve('');
 assert.equal(await installing,false);assert.equal(f.stats.quit,0);
});
