'use strict';
// Build-only contract: feed the just-built Setup to the existing app updater
// as GitHub's next release. Never execute the Setup or use a real user profile.
const assert=require('node:assert/strict');
const {createReadStream}=require('node:fs');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {Readable}=require('node:stream');
const preview=require('../../backend/preview-update');
const {Updater,getRelease,ORIGIN}=require('../../backend/verified-update');

async function check(directory) {
  const receipt=JSON.parse(await fs.readFile(path.join(directory,'preview-build.json'),'utf8'));
  const target=preview.artifact(receipt.previewRevision);
  const preceding=preview.artifact(receipt.previewRevision-1);
  assert.ok(target&&preceding,'the preceding Preview must be known');
  assert.deepEqual(preview.nextArtifact(preceding.version),target);
  assert.deepEqual(preview.nextArtifact(target.version),preview.artifact(target.revision+1));
  assert.equal(receipt.sourceRepository,ORIGIN);
  assert.equal(receipt.channel,target.channel);
  assert.equal(receipt.version,'1.0.15');
  assert.equal(receipt.prerelease,true);
  assert.equal(receipt.updaterEligible,true);
  assert.equal(receipt.stableUpdaterEligible,false);
  assert.equal(receipt.previewTag,target.tag);
  assert.equal(receipt.previewInstallVersion,target.version);
  assert.equal(receipt.installer,target.name);
  assert.equal(receipt.profileDirectory,'%LOCALAPPDATA%\\FloatingLyrics-Preview');
  assert.equal(receipt.installationDirectory,'%LOCALAPPDATA%\\Programs\\FloatingLyrics-Preview');
  assert.equal((await fs.readFile(path.join(directory,'preview-sha256.txt'),'ascii')).trim(),
    receipt.setupSHA256+' *'+target.name);
  const exe=path.join(directory,target.name);
  const asset={name:target.name,state:'uploaded',browser_download_url:target.url,
    size:receipt.installerBytes,digest:'sha256:'+receipt.setupSHA256};
  const raw={draft:false,prerelease:receipt.prerelease,tag_name:target.tag,html_url:target.page,assets:[asset]};
  const cdn='https://release-assets.githubusercontent.com/github-production-release-asset/1/preview-setup';
  const urls=[],nextUrls=[];
  assert.throws(()=>getRelease(raw,'1.0.15'),/不是正式发布/);
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'fici-preview-build-contract-'));
  try {
    const forbidden=()=>assert.fail('checking/downloading must not open or install a package');
    const old=new Updater({current:preceding.version,installed:true,previewChannel:true,
      cache:path.join(root,'old-cache'),open:forbidden,quit:forbidden,
      // A real NTFS runner exercises the ordinary Internet-mark path too.
      ...(process.platform==='win32'?{}:{mark:async()=>{}}),
      get:async (url,{signal})=>{
        urls.push(url);
        if(url===target.api)return Response.json(raw);
        if(url===target.url)return Response.redirect(cdn,302);
        assert.equal(url,cdn,'Preview must not contact a different host or tag');
        return new Response(Readable.toWeb(createReadStream(exe,{signal})),{headers:{
          'content-length':String(asset.size),'content-type':'application/octet-stream'}});
      }});
    assert.equal(await old.startup(),true,old.state.error);
    assert.equal(old.state.phase,'ready');
    assert.equal(old.canInstall,true);
    assert.equal(old.ready.release.hash,receipt.setupSHA256);
    assert.equal(path.basename(old.ready.target),target.name);
    assert.deepEqual(urls,[target.api,target.url,cdn]);
    if(process.platform==='win32')assert.match(await fs.readFile(old.ready.target+':Zone.Identifier','ascii'),/^\[ZoneTransfer\]\r\nZoneId=3\r\n/);
    const newer=new Updater({current:target.version,installed:true,previewChannel:true,
      cache:path.join(root,'new-cache'),open:forbidden,quit:forbidden,
      get:async url=>{nextUrls.push(url);return new Response('Not found',{status:404});}});
    assert.equal(await newer.startup(),true,newer.state.error);
    assert.equal(newer.state.phase,'current');
    assert.deepEqual(nextUrls,[preview.artifact(target.revision+1).api]);
    console.log(`Preview ${preceding.revision} verified ${target.name}: ${asset.size} bytes, ${asset.digest}; Preview ${target.revision} checked only the next tag.`);
  } finally {
    await fs.rm(root,{recursive:true,force:true});
  }
}
check(process.argv[2]).catch(e=>{console.error(e);process.exitCode=1;});
