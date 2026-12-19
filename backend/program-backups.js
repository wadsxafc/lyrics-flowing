'use strict';
// After a verified installed GUI starts, reclaim only identical large distribution files in
// older managed backups. Never process original user folders, orphan backups, the active tree,
// the latest full rollback backup, or unknown/changed files.
const fs=require('node:fs/promises');
const path=require('node:path');
const {createHash}=require('node:crypto');
const ARRAY_MAX=1024, FAMILY='wadsxafc/lyrics-flowing/windows-x64';
const legacy=new Set(['e0f064b61adfe3f64a79f99a3fa0a838806d6200','c1d692c9b12fc34a4541f715b7d2c1b9d6cc5ecc']);
const ver=/^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})$/;
function order(a,b){const n=b.split('.').map(Number);return a.split('.').map(Number).reduce((v,c,i)=>v||Math.sign(c-n[i]),0);}
async function normal(p,dir){
  const s=await fs.lstat(p);if(s.isSymbolicLink()||(dir?!s.isDirectory():(!s.isFile()||s.nlink!==1))||path.relative(path.resolve(p),await fs.realpath(p))!=='')throw Error('unknown path');return s;
}
async function readSmall(p,limit){if((await normal(p,false)).size>limit)throw Error('large');return fs.readFile(p);}
function ini(bytes){
  const decoded=(bytes[0]===255&&bytes[1]===254?bytes.toString('utf16le'):bytes.toString('utf8')).replace(/^\uFEFF/,'');
  const result=Object.create(null);let section='';
  for(const line of decoded.split(/\r?\n/)){
    const match=/^\[([^\]]+)]$/.exec(line);
    if(match){section=match[1];continue;}
    const kv=/^([A-Za-z]+)=(.+)$/.exec(line);if(section==='Package'&&kv)result[kv[1]]=kv[2];
  }
  return result;
}
async function assetSet(dir,info){
  if(info.Family!==FAMILY||!ver.test(info.Version)||!/^[a-f0-9]{40}$/.test(info.Commit)||!/^[a-f0-9]{64}$/.test(info.PayloadSHA||''))return null;
  const bytes=await readSmall(path.join(dir,'.fici-program-files.json'),200*1024);
  if(createHash('sha256').update(bytes).digest('hex')!==info.PayloadSHA)return null;
  const data=JSON.parse(bytes.toString('utf8'));
  if(data.family!==FAMILY||data.sourceCommit!==info.Commit||!data.files||Object.keys(data.files).length>ARRAY_MAX)return null;
  return data.files;
}
function runtimeName(file){
  if(!/^engine\/[a-zA-Z0-9_.! /-]{1,200}$/.test(file))return false;
  return file.split('/').every(s=>s!=='.'&&s!=='..'&&s.length>0&&!/[. ]$/.test(s)) &&
    /\.(exe|dll|pyd|pak|bin|dat|zip|lib)$/i.test(file);
}
async function pruneProgramBackups({programs,current,limit=1}){
  if(!ver.test(current))return;
  await normal(programs,true);
  const live=path.join(programs,'FloatingLyrics');await normal(live,true);
  const liveReceipt=ini(await readSmall(path.join(live,'.fici-install.ini'),8192));
  const liveFiles=await assetSet(live,liveReceipt);
  if(!liveFiles||liveReceipt.Version!==current)return;
  const dirs=(await fs.readdir(programs)).filter(x=>x.startsWith('FloatingLyrics.previous-for-')).map(x=>x.slice('FloatingLyrics.previous-for-'.length))
    .filter(v=>ver.test(v)&&order(v,current)<=0).sort((a,b)=>order(b,a));
  let workers=0,keptNewest=false;
  for(const version of dirs) {
    if(workers>=limit)break;
    const root=path.join(programs,'FloatingLyrics.previous-for-'+version);
    try{
      await normal(root,true);const info=ini(await readSmall(path.join(root,'.fici-install.ini'),8192));
      const stamp=JSON.parse((await readSmall(path.join(root,'build-info.json'),8192)).toString('utf8'));
      if(stamp.commit!==info.Commit||stamp.upstream!=='https://github.com/wadsxafc/lyrics-flowing')continue;
      let files=await assetSet(root,info);
      if(!files){if(!legacy.has(info.Commit))continue;files=liveFiles;} // legacy: only bytes identical to the current distribution are known.
      if(!keptNewest){keptNewest=true;continue;} // also retain the only remaining valid backup after a reinstall
      let touched=0;
      for(const [name,expected] of Object.entries(files)){
        if(!runtimeName(name)||!/^[a-f0-9]{64}$/.test(expected))continue;
        const p=path.join(root,...name.split('/'));
        try {
          const st=await normal(p,false);if(st.size<128*1024||st.size>400*1024*1024)continue;
          const hash=createHash('sha256');const f=await fs.open(p,'r');
          try{for await(const b of f.createReadStream({autoClose:false}))hash.update(b);}finally{await f.close();}
          if(hash.digest('hex')!==expected)continue;
          const now=await normal(p,false);
          if(now.ino!==st.ino||now.mtimeMs!==st.mtimeMs||now.size!==st.size)continue;
          await fs.unlink(p);touched++;
        } catch{/* altered, busy, not ordinary or not present: leave it alone */}
      }
      if(touched)workers++;
    }catch{/* never adopt or remove unknown directories */}
  }
}
module.exports={pruneProgramBackups,ini,runtimeName};
