'use strict';
const fs=require('node:fs/promises');
const sync=require('node:fs');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {createHash,randomBytes}=require('node:crypto');

const FORMAT='fici-stable-update-1';
const WAIT_FOR_WINDOWS_MS=120_000;
const VERSION=/^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})$/;
const COMMIT=/^[a-f0-9]{40}$/;
const SHA=/^[a-f0-9]{64}$/;
const TOKEN=/^[a-f0-9]{32}$/;
const family='wadsxafc/lyrics-flowing/windows-x64';
const runtime=Object.freeze([
  'python.exe','python313.dll','python3.dll','python313.zip','python313._pth',
  'vcruntime140.dll','vcruntime140_1.dll','_ctypes.pyd','libffi-8.dll','_hashlib.pyd','libcrypto-3.dll',
]);
const helper='stable_install_runner.py';
const claims=['request.ini','ready.ini','ready-tmp.ini','proceed.ini','proceed-tmp.ini','runner-result.json','runner-result-tmp.json','runner-trace.jsonl'];
const eq=(a,b)=>path.resolve(a).toLowerCase()===path.resolve(b).toLowerCase();
const must=(ok,message)=>{if(!ok)throw new Error(message);};
async function plainDir(p) {
  const s=await fs.lstat(p);
  must(s.isDirectory()&&!s.isSymbolicLink()&&eq(await fs.realpath(p),p),'Unexpected update directory.');
}
async function regular(p,max) {
  const s=await fs.lstat(p);
  must(s.isFile()&&!s.isSymbolicLink()&&s.nlink===1&&s.size<=max,'Unexpected update file.');
  return fs.readFile(p);
}
const sha=data=>createHash('sha256').update(data).digest('hex');
function iniText(values) {
  // All values are fixed ASCII constants, versions, hashes, or decimal digits.
  must(Object.entries(values).every(([k,v])=>/^[A-Za-z][A-Za-z0-9]*$/.test(k)&&/^[A-Za-z0-9_.-]+$/.test(v)),'Invalid handoff field.');
  return '[Handoff]\r\n'+Object.entries(values).map(([k,v])=>k+'='+v).join('\r\n')+'\r\n';
}
function readIni(literal,section) {
  if(Buffer.isBuffer(literal))literal=literal[0]===0xff&&literal[1]===0xfe?literal.toString('utf16le'):literal.toString('utf8');
  const lines=literal.replace(/^\uFEFF/,'').split(/\r?\n/);
  const j={};let active=false;
  for(const line of lines) {
    if(!line)continue;
    if(/^\[.*\]$/.test(line)){active=line==='['+section+']';continue;}
    if(!active)continue;
    const m=/^([A-Za-z][A-Za-z0-9]*)=([^\r\n]+)$/.exec(line);
    if(!m||Object.hasOwn(j,m[1])||m[1]==='__proto__'||m[1]==='constructor')throw Error('Invalid upgrade receipt.');
    j[m[1]]=m[2];
  }
  return j;
}
async function copyTrusted(from,to,hash) {
  must(SHA.test(hash||''),'Runner file absent from the installed manifest.');
  const bytes=await regular(from,20*1024*1024);
  must(sha(bytes)===hash,'Installed updater runner was modified.');
  await fs.writeFile(to,bytes,{flag:'wx',mode:0o700});
}
async function clearKnownRunner(dir,claimFiles=false) {
  try{await plainDir(dir);}catch{return;}
  // No recursive delete or traversal of unknown/reparse entries.
  const leaves=[helper,...runtime,...(claimFiles?claims:[])];
  for(const leaf of leaves){
    const p=path.join(dir,leaf);
    try {
      const s=await fs.lstat(p);
      if(s.isFile()&&!s.isSymbolicLink()&&s.nlink===1)await fs.unlink(p);
    }catch{}
  }
  if(claimFiles)try{await fs.rmdir(dir);}catch{}
}
async function pruneStaleRuns(cache,now=Date.now) {
  try{await plainDir(cache);}catch{return;}
  for(const name of (await fs.readdir(cache)).slice(0,64)) {
    if(!/^v\d{1,5}\.\d{1,5}\.\d{1,5}-[a-f0-9]{64}$/.test(name))continue;
    const dir=path.join(cache,name);
    try{
      await plainDir(dir);
      for(const entry of (await fs.readdir(dir)).slice(0,64)){
        if(!/^handoff-[a-f0-9]{32}$/.test(entry))continue;
        const tx=path.join(dir,entry);
        try{
          await plainDir(tx);
          const p=path.join(tx,'runner-result.json');
          const info=JSON.parse((await regular(p,2048)).toString('utf8'));
          if(info.format!==FORMAT||info.token!==entry.slice(8))continue;
          const old=now()-(await fs.lstat(p)).mtimeMs;
          // Clear copied program bytes on a later launch while leaving fresh
          // diagnostics intact. Very old known transactions can be removed.
          if(old>30_000)await clearKnownRunner(tx,old>7*86_400_000);
        }catch{}
      }
    }catch{}
  }
}

// Native bootstrap stderr can contain absolute paths or environment details.
// Keep at most the classification, never the raw diagnostic text.
function pythonDiagnostic(stderr) {
  const known=new Set(['ctypes','_ctypes','_hashlib','hashlib','encodings','configparser','struct','winreg']);
  const module=/No module named ['"]([A-Za-z_][A-Za-z_0-9]*)['"]/.exec(stderr)?.[1];
  if(module)return known.has(module)?'missing-module:'+module:'missing-module:other';
  if(/Fatal Python error|init_fs_encoding|failed to get the Python codec/i.test(stderr))return 'python-bootstrap';
  if(/DLL load failed|could not find module|not a valid Win32 application/i.test(stderr))return 'windows-library-load';
  if(/can't open file|could not open the specified file/i.test(stderr))return 'entry-file';
  if(/PermissionError|Access is denied/i.test(stderr))return 'permission-denied';
  return stderr?'other-python-stderr':'no-stderr';
}
const errorCode=e=>typeof e?.code==='string'&&/^[A-Z0-9_]+$/.test(e.code)&&e.code.length<=35?e.code:'rejected';
const nativeEvents=new Set([
  'python-imports-ok','runtime-ready','working-directory-verified','request-validated','supervisor-slot-acquired',
  'parent-process-verified','previous-installation-verified','setup-bytes-verified','before-windows-shell',
  'windows-opened','ready','rejected','failed','installed','restored',
]);

function stableInstaller({exe,local,commit,current,launch=spawn,clock=Date.now,token=()=>randomBytes(16).toString('hex'),waitMs=WAIT_FOR_WINDOWS_MS,log=()=>{}}){
  const cache=path.join(local,'FloatingLyrics-UpdateCache');
  const root=path.join(local,'Programs','FloatingLyrics');
  const installed=path.join(root,'engine','resources','app');
  return async (ready,{state,releaseLock})=>{
    const release=ready.release,t=token(),start=clock();
    const report=(event,code=0)=>{try{log(event,code);}catch{}};
    let checkpoint='canonical-package-origin',tx;
    try {
    must(TOKEN.test(t)&&COMMIT.test(commit)&&VERSION.test(current)&&VERSION.test(release.version)
      &&SHA.test(release.hash)&&Number.isSafeInteger(release.size)&&release.size>=128,'Invalid verified release.');
    must(eq(exe,path.join(root,'engine','FloatingLyrics.exe')),'The installer runner must be from the real installed app.');
    const dir=path.join(cache,'v'+release.version+'-'+release.hash);
    const filename='FloatingLyrics-'+release.version+'-win64-Setup.exe';
    must(release.name===filename&&eq(ready.target,path.join(dir,filename)),'Unexpected verified executable path.');
    const expectedUrl='https://github.com/wadsxafc/lyrics-flowing/releases/download/v'+release.version+'/'+filename;
    must(release.url===expectedUrl,'Unexpected verified executable source.');
    const dirs=[
      ['known-folder',local],['update-cache',cache],['release-cache',dir],['installed-root',root],
      ['installed-engine',path.dirname(exe)],['installed-resources',path.dirname(installed)],
      ['installed-app',installed],['backend',path.join(installed,'backend')],
      ['runtime',path.join(installed,'runtime')],['runtime-python',path.join(installed,'runtime','python')],
    ];
    for(const [label,p] of dirs){checkpoint='plain-directory-'+label;await plainDir(p);}
    checkpoint='installed-receipt-manifest';
    const receipt=readIni(await regular(path.join(root,'.fici-install.ini'),8192),'Package');
    const own=await regular(path.join(root,'.fici-program-files.json'),2*1024*1024);
    const manifest=JSON.parse(own);
    must(receipt.Commit===commit&&receipt.Version===current&&receipt.Family===family&&receipt.PayloadSHA===sha(own)
      &&manifest.family===family&&manifest.sourceCommit===commit,'Base installer receipt is inconsistent.');
    must(SHA.test(manifest.files['FloatingLyrics.exe']||''),'Missing initial launcher hash.');
    checkpoint='transaction-create';
    const fresh=path.join(dir,'handoff-'+t);
    await fs.mkdir(fresh,{mode:0o700});
    tx=fresh;
      for(const leaf of runtime) {
        checkpoint='copy-'+leaf;
        await copyTrusted(path.join(installed,'runtime','python',leaf),path.join(tx,leaf),
          manifest.files['engine/resources/app/runtime/python/'+leaf]);
      }
      checkpoint='copy-runner-script';
      await copyTrusted(path.join(installed,'backend',helper),path.join(tx,helper),
        manifest.files['engine/resources/app/backend/'+helper]);
      checkpoint='write-request';
      await fs.writeFile(path.join(tx,'request.ini'),iniText({
        Format:FORMAT,Token:t,OldVersion:current,OldCommit:commit,OldLauncherSHA256:manifest.files['FloatingLyrics.exe'],
        TargetVersion:release.version,TargetSHA256:release.hash,TargetSize:String(release.size),
        Expires:String(Math.ceil((start+waitMs)/1000)),ParentPid:String(process.pid),
      }),{flag:'wx',mode:0o600});
      report('update-native-prepared','verified-runtime-and-request');
    } catch(error) {
      report('update-native-preflight-rejected',checkpoint+':'+errorCode(error));
      if(tx)await clearKnownRunner(tx,true);
      throw error;
    }

    let child;
    try { child=launch(path.join(tx,'python.exe'),['-I','-B',path.join(tx,helper)],{
      cwd:tx,shell:false,windowsHide:true,detached:true,stdio:['ignore','pipe','pipe'],
    }); } catch(error) {
      report('update-spawn-rejected',errorCode(error));
      await clearKnownRunner(tx,true);
      throw error;
    }
    let granted=false,expired=false,seenReady=false,closed=false,exited=false,buffer='',stderr='';
    let lastStage='no-python-frame';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data',chunk=>{if(stderr.length<2048)stderr+=chunk.slice(0,2048-stderr.length);});
    child.once('spawn',()=>report('update-runner-process-created','copied-runtime-detached'));
    child.once('exit',(code,signal)=>{
      exited=true;
      report('update-runner-native-exit',Number.isInteger(code)?code:signal==='SIGTERM'? 'terminated':'unknown');
    });
    return new Promise(resolve=>{
      const timer=setTimeout(()=>{
        expired=true;
        if(!granted&&!closed){report('update-native-deadline',lastStage);state('shell-pending');}
      },Math.max(1,waitMs-(clock()-start)));
      timer.unref?.();
      async function readyToCommit(msg){
        if(seenReady||closed||exited||expired||clock()>=start+waitMs)return;
        seenReady=true;
        try{
          const r=readIni(await regular(path.join(tx,'ready.ini'),2048),'Handoff');
          if(closed||exited||expired||clock()>=start+waitMs||r.Token!==t||r.TargetVersion!==release.version
              ||!COMMIT.test(r.TargetCommit||'')||r.TargetCommit!==msg.commit){
            report('update-ready-proof-rejected','state-or-receipt-mismatch');return;
          }
          // releaseLock uses this synchronous, tiny create as its exact commit
          // point. Only afterwards can the old Electron process start quitting.
          granted=releaseLock(()=>{
            const grant=path.join(tx,'proceed.ini'), pending=path.join(tx,'proceed-tmp.ini');
            must(!sync.existsSync(grant),'A cutover grant already exists.');
            sync.writeFileSync(pending,iniText({Token:t,TargetCommit:r.TargetCommit}),{flag:'wx',mode:0o600});
            sync.renameSync(pending,grant); // The installer never reads a partial grant.
            clearTimeout(timer);child.unref?.();child.stdout?.unref?.();child.stderr?.unref?.();
          });
        }catch(error){report('update-commit-not-granted',errorCode(error));}
      }
      function result(event,msg) {
        if(msg.token!==t||!nativeEvents.has(event))return;
        lastStage=event;
        report('update-runner-'+event,Number.isSafeInteger(msg.code)?msg.code:0);
        if(event==='windows-opened'&&!expired)state('installer-preparing');
        if(event==='ready')void readyToCommit(msg);
      }
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data',chunk=>{
        buffer+=chunk;
        if(buffer.length>8192){expired=true;buffer='';return;}
        let i;while((i=buffer.indexOf('\n'))>=0){
          const l=buffer.slice(0,i);buffer=buffer.slice(i+1);
          try {const body=JSON.parse(l);if(body?.format===FORMAT)result(body.stage,body);}catch{}
        }
      });
      function ended(error,code) {
        if(closed)return;
        closed=true;clearTimeout(timer);
        if(error)report('update-runner-not-started',errorCode(error));
        if(!granted) {
          report('update-runner-bootstrap-class',pythonDiagnostic(stderr));
          report('update-runner-closed-without-grant',lastStage+':'+(Number.isInteger(code)?code:'no-code'));
        }
        void clearKnownRunner(tx);
        resolve(granted);
      }
      child.once('error',ended);
      child.once('close',code=>ended(null,code));
    });
  };
}
module.exports={FORMAT,WAIT_FOR_WINDOWS_MS,stableInstaller,pruneStaleRuns,iniText,readIni,runtime,helper,pythonDiagnostic};
