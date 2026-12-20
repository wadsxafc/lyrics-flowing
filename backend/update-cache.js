'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const preview=require('./preview-update');
const V='(0|[1-9]\\d{0,4})\\.(0|[1-9]\\d{0,4})\\.(0|[1-9]\\d{0,4})';
const segment=new RegExp('^v('+V+')-([a-f0-9]{64})$');
const receipt='.floating-lyrics-cache-v1.json';
function manifest(rel){
  const isPreview=rel.channel===preview.CHANNEL;
  return JSON.stringify({owner:isPreview?'wadsxafc/lyrics-flowing/preview-cache-v1':'wadsxafc/lyrics-flowing/update-cache-v1',
    version:rel.version,size:rel.size,sha256:rel.hash,...(isPreview?{tag:rel.tag}:{})})+'\n';
}
async function regular(p){const st=await fs.lstat(p);if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1)throw Error('更新缓存含有非普通文件。');return st;}
async function boundedReceipt(dir){
  const filename=path.join(dir,receipt);if ((await regular(filename)).size>2048)throw Error('更新缓存标记异常。');
  return fs.readFile(filename,'utf8');
}
async function ownedDir(base,rel,plainDir) {
  const dir=path.join(base,'v'+rel.version+'-'+rel.hash);
  let exists=true;try{await fs.lstat(dir);}catch(e){if(e.code!=='ENOENT')throw e;exists=false;}
  if(!exists){
    // Publish a complete receipt, not an empty final directory, if the process
    // exits between mkdir and write. A crashed fresh-* is never an update.
    const fresh=await fs.mkdtemp(path.join(base,'fresh-'));
    try {
      await fs.writeFile(path.join(fresh,receipt),manifest(rel),{flag:'wx',mode:0o600});
      try{await fs.rename(fresh,dir);}catch(e){if(!['EEXIST','ENOTEMPTY','EPERM'].includes(e.code))throw e;}
    }finally{await fs.unlink(path.join(fresh,receipt)).catch(()=>{});await fs.rmdir(fresh).catch(()=>{});}
  }
  await plainDir(dir);
  if(await boundedReceipt(dir)!==manifest(rel))throw Error('不能确认该缓存属于浮词。');
  return dir;
}
async function listOwned(base,plainDir,previewChannel=false){
  try{await plainDir(base);}catch{return [];}
  const found=[];
  for(const leaf of (await fs.readdir(base)).slice(0,64)){
    const m=segment.exec(leaf);if(!m)continue;const dir=path.join(base,leaf);
    try{
      await plainDir(dir);const raw=await boundedReceipt(dir),j=JSON.parse(raw);
      const version=m[1],name='FloatingLyrics-'+version+'-win64-Setup.exe';
      const identity=previewChannel?preview.forVersion(version):
        {name,url:'https://github.com/wadsxafc/lyrics-flowing/releases/download/v'+version+'/'+name};
      if(!identity)continue;
      const data={...identity,version,hash:m[5],size:j.size};
      if(!Number.isSafeInteger(j.size)||j.size<128||j.size>300*1024*1024||manifest(data)!==raw)continue;
      found.push({dir,release:{...data,update:true}});
    }catch{/* Unknown and redirected folders are not ours. */}
  }
  return found;
}
async function discard(base,entry,plainDir){
  const {dir,release}=entry; await plainDir(base); await plainDir(dir);
  if(await boundedReceipt(dir)!==manifest(release))return;
  for(const name of await fs.readdir(dir)) {
    if(name!==release.name&&!/^partial-[a-f0-9-]{36}\.tmp$/.test(name))continue;
    const p=path.join(dir,name);try{await regular(p);await fs.unlink(p);}catch{/* never follow links */}
  }
  const rest=await fs.readdir(dir);
  if(rest.length===1&&rest[0]===receipt){await fs.unlink(path.join(dir,receipt));await fs.rmdir(dir).catch(()=>{});}
}
module.exports={ownedDir,listOwned,discard};
