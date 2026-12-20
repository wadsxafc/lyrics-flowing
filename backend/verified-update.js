'use strict';
// No renderer IPC, remote code, repository discovery, credentials, mirrors or silent execution.
const fs = require('node:fs/promises');
const { createHash, randomUUID } = require('node:crypto');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const {ownedDir,listOwned,discard}=require('./update-cache');
const preview=require('./preview-update');

const ORIGIN = 'https://github.com/wadsxafc/lyrics-flowing';
const RELEASES = ORIGIN + '/releases/latest';
const ENDPOINT = 'https://api.github.com/repos/wadsxafc/lyrics-flowing/releases/latest';
const CDN = 'release-assets.githubusercontent.com';
const MIN = 128; // outer NSIS stub can be x86 even when its payload is x64.
const MAX = 300 * 1024 * 1024;
const INTERVAL = 6 * 60 * 60 * 1000;
const VERSION = /^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})$/;
const fail = message => {throw new Error(message);};
const headers = (accept) => ({'Accept':accept, 'Accept-Encoding':'identity', 'User-Agent':'FloatingLyrics-Updater'});
const compare = (a,b) => {
  if (!VERSION.test(a) || !VERSION.test(b)) fail('版本号无效。');
  const y = b.split('.').map(Number);
  return a.split('.').map(Number).reduce((c,v,i) => c || Math.sign(v - y[i]),0);
};

function getRelease(raw, current) {
  if (raw?.draft !== false || raw?.prerelease !== false || typeof raw?.tag_name !== 'string' || !raw.tag_name.startsWith('v')) fail('不是正式发布。');
  const ver = raw.tag_name.slice(1);
  const delta = compare(ver, current);
  if (raw.html_url !== ORIGIN + '/releases/tag/v' + ver) fail('版本来源不符。');
  if (delta <= 0) return {version:ver, update:false,ahead:delta<0};
  const name = 'FloatingLyrics-' + ver + '-win64-Setup.exe';
  const url = ORIGIN + '/releases/download/v' + ver + '/' + name;
  const a = Array.isArray(raw.assets) ? raw.assets.filter(x => x?.name === name) : [];
  if (a.length !== 1 || a[0].state !== 'uploaded' || a[0].browser_download_url !== url ||
      !Number.isSafeInteger(a[0].size) || a[0].size < MIN || a[0].size > MAX ||
      !/^sha256:[a-f0-9]{64}$/.test(a[0].digest || '')) fail('官方安装包还没有完整的校验信息。');
  return Object.freeze({version:ver, update:true, name, url, size:a[0].size, hash:a[0].digest.slice(7)});
}
function redirects(raw) {
  if (typeof raw !== 'string' || raw.length > 16000) return false;
  let u; try { u = new URL(raw); } catch { return false; }
  return u.protocol === 'https:' && !u.port && !u.hash && !u.username && !u.password &&
    u.hostname === CDN && /^\/github-production-release-asset\/\d+\/[A-Za-z0-9-]+$/.test(u.pathname);
}
async function response(get, url, binary, signal, allowMissing = false) {
  for (let i = 0; i < 3; i++) {
    const r = await get(url, {method:'GET',signal,redirect:'manual',credentials:'omit',cache:'no-store',
      headers:{...headers(binary ? 'application/octet-stream' : 'application/vnd.github+json'),...(!binary ? {'X-GitHub-Api-Version':'2022-11-28'} : {})}});
    const next = r.headers.get('location');
    if (r.status === 200) {
      if ((r.url && r.url !== url) || !r.body) {await r.body?.cancel();fail('意外的下载地址或空响应。');}
      return r;
    }
    await r.body?.cancel();
    if (allowMissing && !binary && r.status===404 && (!r.url || r.url===url)) return null;
    if (binary && [301,302,303,307,308].includes(r.status) && redirects(next) && i < 2) {url = next; continue;}
    fail(r.status === 403 || r.status === 429 ? 'GitHub 暂时限制查询，请稍后再试。' : 'GitHub 无法提供已核验的更新（HTTP ' + r.status + '）。');
  }
  fail('下载跳转过多。');
}
async function metadata(get, current, signal, previewChannel=false) {
  const expected=previewChannel?preview.nextArtifact(current):null;
  if(previewChannel&&!expected)return {version:current,update:false,ahead:false};
  const r=await response(get,expected?expected.api:ENDPOINT,false,signal,!!expected);
  if(!r)return {version:current,update:false,ahead:false};
  if (!(r.headers.get('content-type') || '').toLowerCase().includes('json')) {await r.body.cancel(); fail('更新清单不是 JSON。');}
  const chunks=[]; let n=0;
  for await (const c of r.body) {
    n += c.length; if (n > 256*1024) fail('更新清单过大。');
    chunks.push(c);
  }
  const raw=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  return expected?preview.decode(raw,expected):getRelease(raw,current);
}
async function plainDir(p, create = false) {
  if (create) {try {await fs.mkdir(p,{mode:0o700});} catch(e) {if(e.code !== 'EEXIST') throw e;}}
  const st = await fs.lstat(p);
  if (!st.isDirectory() || st.isSymbolicLink() || path.relative(path.resolve(p),await fs.realpath(p)) !== '') fail('更新缓存路径不是正常目录。');
}
async function assertPlainFile(p) {
  const st = await fs.lstat(p);
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) fail('安装包不是普通文件。');
  return st;
}
async function verify(p, release) {
  if ((await assertPlainFile(p)).size !== release.size) fail('安装包不完整。');
  const file=await fs.open(p,'r');
  try {
    const st=await file.stat();
    if (!st.isFile() || st.nlink!==1 || st.size!==release.size) fail('安装包已改变。');
    const head=Buffer.alloc(64); if ((await file.read(head,0,64,0)).bytesRead !== 64 || head.toString('ascii',0,2)!=='MZ') fail('文件不是 Windows 安装程序。');
    const offset=head.readUInt32LE(60), pe=Buffer.alloc(6);
    if (offset<64 || offset>Math.min(release.size-6,1024*1024) || (await file.read(pe,0,6,offset)).bytesRead!==6 ||
        pe.readUInt32LE()!==0x4550 || ![0x14c,0x8664].includes(pe.readUInt16LE(4))) fail('安装程序格式不符。');
    const hash=createHash('sha256'); for await (const bytes of file.createReadStream({start:0,autoClose:false})) hash.update(bytes);
    if (hash.digest('hex')!==release.hash) fail('安装包 SHA-256 不匹配。');
  } finally {await file.close();}
}
async function internetMark(p, release) {
  // NTFS ADS: if the volume cannot preserve the zone, do not offer native launch.
  const content='[ZoneTransfer]\r\nZoneId=3\r\nHostUrl='+release.url+'\r\n';
  await fs.writeFile(p+':Zone.Identifier',content,{encoding:'ascii'});
  if ((await fs.readFile(p+':Zone.Identifier','ascii'))!==content) fail('Windows 未能保留文件的互联网来源。');
}
async function stage(get, base, release, signal, onProgress, mark=internetMark) {
  await plainDir(path.dirname(base)); await plainDir(base,true);
  const dir=await ownedDir(base,release,plainDir);
  const target=path.join(dir,release.name);
  // An unfinished file is never considered a package; never remove arbitrary directory entries.
  for (const entry of (await fs.readdir(dir)).slice(0,48)) {
    if (!/^partial-[a-f0-9-]{36}\.tmp$/.test(entry)) continue;
    const candidate=path.join(dir,entry); const st=await fs.lstat(candidate);
    if (st.isFile()&&!st.isSymbolicLink()&&st.nlink===1&&Date.now()-st.mtimeMs>24*60*60*1000) await fs.unlink(candidate);
  }
  let exists=false;
  try {await assertPlainFile(target); exists=true;} catch(e) {if(e.code!=='ENOENT') throw e;}
  if (exists) {
    let valid=true; try {await verify(target,release);} catch {valid=false;}
    if(valid){await mark(target,release);return target;}
    // Only an ordinary, single-link asset under our matching cache receipt is ours to replace.
    await plainDir(dir);await assertPlainFile(target);await fs.unlink(target);
  }
  const tmp=path.join(dir,'partial-'+randomUUID()+'.tmp');
  // Temporary package stays inert throughout transfer. Never start an EXE from partial bytes.
  const out=await fs.open(tmp,'wx',0o600);
  try {
    const r=await response(get,release.url,true,signal); const length=r.headers.get('content-length');
    if (length!==null && (!/^\d+$/.test(length)||Number(length)!==release.size)) {await r.body.cancel();fail('下载长度与官方记录不符。');}
    const type=(r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!['application/octet-stream','application/x-msdownload','application/x-msdos-program','application/vnd.microsoft.portable-executable'].includes(type)) {
      await r.body.cancel(); fail('下载的不是 Windows 安装包。');
    }
    let n=0,last=-1; const hash=createHash('sha256');
    for await (const bytes of r.body) {
      signal.throwIfAborted(); n+=bytes.length; if(n>release.size) fail('下载长度超过官方记录。');
      hash.update(bytes); let pos=0; while(pos<bytes.length) { const {bytesWritten}=await out.write(bytes,pos,bytes.length-pos); if(!bytesWritten) fail('不能写入更新缓存。'); pos+=bytesWritten; }
      const percent=Math.floor(n/release.size*10)*10; if(percent!==last) {last=percent;onProgress(percent);}
    }
    if(n!==release.size || hash.digest('hex')!==release.hash) fail('下载不完整或 SHA-256 不匹配。');
    await out.sync(); await out.close(); await verify(tmp,release); await mark(tmp,release); signal.throwIfAborted();
    // Single updater instance. Recheck the directory just before publishing the verified file.
    await plainDir(dir); try {await fs.lstat(target);fail('更新缓存出现另一个文件，请重试。');} catch(e) {if(e.code !== 'ENOENT') throw e;}
    await fs.rename(tmp,target); return target;
  } finally {
    await out.close().catch(()=>{}); await fs.unlink(tmp).catch(()=>{});
  }
}
function managedInstall(platform, arch, packaged, exe, local, commit, expected, marker) {
  if(platform!=='win32'||arch!=='x64'||!packaged||!local||!expected||!/^[a-f0-9]{40}$/.test(commit||'')||marker!==commit) return false;
  const norm=p=>path.win32.resolve(p).toLowerCase();
  return norm(exe)===norm(path.win32.join(local,'Programs','FloatingLyrics','engine','FloatingLyrics.exe'));
}

class Updater extends EventEmitter {
  constructor({current, installed, get, cache, mark=internetMark, open, reveal, copyFolder, quit, installDriver=null, updateLog=()=>{}, handoffMs=18000, now=Date.now, enabled=true,lastChecked=0, save=()=>{},previewChannel=false}) {
    super();Object.assign(this,{current,installed,get,cache,mark,open,revealFile:reveal,copyFolder,quit,installDriver,updateLog,handoffMs,now,enabled,lastChecked,save,previewChannel});
    this.state={phase:'idle',latest:'',percent:0};this.job=null;this.ready=null;this.ctrl=null;this.installing=false;this.handoff=null;this.stopped=false;
  }
  stateTo(phase,fields={}){this.state={...this.state,phase,error:'',folderCopied:false,...fields};this.emit('state',this.state);}
  async prune(keep) {
    for(const entry of await listOwned(this.cache,plainDir,this.previewChannel))
      if(entry.dir!==keep) await discard(this.cache,entry,plainDir).catch(()=>{});
  }
  async startup(freshness=INTERVAL){
    if(!this.installed||!this.enabled||this.job||this.installing||this.handoff||this.stopped)return;
    if(!this.lastChecked||this.lastChecked>this.now()||this.now()-this.lastChecked>=freshness)return this.check({auto:true});
    try {
      const entries=(await listOwned(this.cache,plainDir,this.previewChannel)).sort((a,b)=>compare(b.release.version,a.release.version));
      const next=this.previewChannel?preview.nextArtifact(this.current):null;
      const recent=entries.find(x=>this.previewChannel?x.release.version===next?.version:compare(x.release.version,this.current)>0);
      if(recent){
        const file=path.join(recent.dir,recent.release.name);await verify(file,recent.release);
        if(this.job||this.installing||this.handoff||this.stopped||!this.enabled)return;
        this.ready={release:recent.release,target:file};this.stateTo('ready',{latest:recent.release.version,cached:true,percent:100});
      }else if(!this.job&&!this.installing&&!this.handoff&&!this.stopped) await this.prune(null);
    }catch{ /* partial or invalid cached downloads never become installable; manual check can retry. */ }
  }
  tick(){if(this.installed && this.enabled && (!this.lastChecked || this.now()-this.lastChecked>=INTERVAL || this.lastChecked>this.now())) return this.check({auto:true});}
  setEnabled(enable){this.enabled=!!enable;if(!this.enabled&&this.autoRunning)this.ctrl?.abort();this.save(this.enabled,this.lastChecked);this.emit('state',this.state);}
  stop(){this.stopped=true;this.ctrl?.abort();}
  cancel(){if(this.job)this.ctrl?.abort();}
  check({auto=false}={}) {
    if(!this.installed || this.installing || this.handoff || this.stopped || (auto && !this.enabled)) return Promise.resolve(false);
    if(this.job)return this.job;
    this.ctrl=new AbortController(); const cancel=this.ctrl.signal; this.autoRunning=auto;
    this.job=(async()=>{
      const fetched=await metadata(this.get,this.current,AbortSignal.any([cancel,AbortSignal.timeout(15000)]),this.previewChannel);
      this.stateTo(fetched.update?'downloading':fetched.ahead?'ahead':'current',{latest:fetched.version,percent:0});
      if(!fetched.update){this.ready=null;await this.prune(null);return true;}
      const target=await stage(this.get,this.cache,fetched,AbortSignal.any([cancel,AbortSignal.timeout(360000)]),
        percent=>this.stateTo('downloading',{percent}),this.mark);
      cancel.throwIfAborted();
      await this.prune(path.dirname(target));this.ready={release:fetched,target};this.stateTo('ready',{cached:false});return true;
    })().catch(e=>{this.ready=null;this.stateTo(cancel.aborted?'idle':'error',{error:cancel.aborted?'':message(e)});return false;})
      .finally(()=>{this.job=null;this.autoRunning=false;this.ctrl=null;this.emit('state',this.state);});
    this.ready=null;this.lastChecked=this.now();this.save(this.enabled,this.lastChecked);this.stateTo('checking');return this.job;
  }
  get canInstall(){return this.installed&&!this.installing&&!this.handoff&&!this.stopped&&!this.job&&!!this.ready;}
  get canReveal(){return this.installed&&!this.installing&&!this.stopped&&!this.job&&!!this.ready&&
    ['shell-error','shell-pending','shell-late','folder-shown','folder-copied'].includes(this.state.phase);}
  async revalidate({release,target}) {
    // A withdrawn/replaced asset is neither opened nor selected in Explorer.
    let phase='official-metadata';
    try {
      const fresh=await metadata(this.get,this.current,AbortSignal.timeout(15000),this.previewChannel);
      if(!fresh.update||fresh.hash!==release.hash||fresh.size!==release.size||fresh.url!==release.url) fail('官方发布已变更，请重新检查。');
      phase='owned-cache-directory';
      await plainDir(this.cache);await plainDir(path.dirname(target));
      phase='setup-pe-size-sha';
      await verify(target,release);
      phase='setup-origin-mark';
      await this.mark(target,release);
      if(this.installDriver)try{this.updateLog('update-revalidation-passed',phase);}catch{}
    }catch(error){
      if(this.installDriver)try{this.updateLog('update-revalidation-rejected',phase);}catch{}
      throw error;
    }
  }
  reveal() {return this.fallback(p=>this.revealFile(p),'folder-shown');}
  copyVerifiedFolder() {
    if(typeof this.copyFolder!=='function')return Promise.resolve(false);
    return this.fallback(p=>this.copyFolder(path.dirname(p)),'folder-copied');
  }
  async fallback(action,done) {
    if(!this.canReveal)return false;
    this.installing=true;const ready=this.ready;
    try {await this.revalidate(ready);}
    catch(e){this.ready=null;if(!this.stopped)this.stateTo('error',{error:message(e)});return false;}
    finally {this.installing=false;}
    if(this.stopped)return false;
    try {
      action(ready.target);
      // Copy is literal folder text; it neither joins a pending Shell call nor
      // changes the original handoff's exit/acceptance result.
      if(!this.handoff)this.stateTo(done);
      else if(done==='folder-copied')this.stateTo(this.state.phase,{folderCopied:true});
      return true;
    } catch {
      if(!this.handoff)this.stateTo('shell-error');
      return false;
    }
  }
  async install() {
    if(!this.canInstall)return false;
    this.installing=true;const ready=this.ready;
    try {
      try {await this.revalidate(ready);}
      catch(e){this.ready=null;if(!this.stopped)this.stateTo('error',{error:message(e)});return false;}
      if(this.stopped)return false;
      const attempt={};this.handoff=attempt;
      this.stateTo('launching');
      if(this.installDriver) {
        let granted=false;
        try {
          await this.installDriver(ready,{
            state:(phase)=>{if(!this.stopped&&this.handoff===attempt&&!granted)this.stateTo(phase);},
            releaseLock:(writeGrant)=>{
              if(this.stopped||this.handoff!==attempt||granted)return false;
              writeGrant(); // The verified Setup has already prepared its candidate.
              granted=true;
              this.quit();
              return true;
            },
          });
        } catch {/* A missing/untrusted runner must not close the current app. */
          try{this.updateLog('update-driver-terminal','could-not-start');}catch{}
        }
        if(!granted&&this.handoff===attempt){
          this.handoff=null;
          if(!this.stopped)this.stateTo('shell-error');
        }
        return granted;
      }
      let timer;
      const settled=Promise.resolve().then(()=>this.stopped?undefined:this.open(ready.target)).then(value=>value==='',()=>false);
      const result=await Promise.race([settled,new Promise(resolve=>{timer=setTimeout(()=>resolve(null),this.handoffMs);})]);
      clearTimeout(timer);
      if(this.stopped)return false;
      if(result===true){this.quit();return true;}
      if(result===false){this.handoff=null;this.stateTo('shell-error');return false;}
      this.stateTo('shell-pending');
      void settled.then(acknowledged=>{
        if(this.stopped||this.handoff!==attempt)return;
        if(!acknowledged)this.handoff=null;
        // Expiry is one-way: a late positive response never closes the running app.
        if(this.ready)this.stateTo(acknowledged?'shell-late':'shell-error');
      });
      return false;
    } finally{this.installing=false;this.emit('state',this.state);}
  }
}
function message(e) {
  if(e?.name==='TimeoutError'||e?.name==='AbortError') return '连接 GitHub 超时。';
  if(/[\u4e00-\u9fff]/.test(e?.message||''))return String(e.message).slice(0,110);
  return '没有取得或校验官方安装包；请检查网络及磁盘空间。';
}
module.exports={ORIGIN,RELEASES,ENDPOINT,INTERVAL,getRelease,metadata,stage,verify,redirects,managedInstall,Updater};
