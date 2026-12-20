'use strict';
const path = require('node:path');

// One explicit run of preview releases, separate from GitHub's stable /latest.
const ORIGIN = 'https://github.com/wadsxafc/lyrics-flowing';
const API = 'https://api.github.com/repos/wadsxafc/lyrics-flowing/releases/tags/';
const CHANNEL = 'manual-preview';
const FAMILY = 'wadsxafc/lyrics-flowing/windows-preview-x64';
const PROGRAM = 'FloatingLyrics-Preview';
const BASE = '1.0.15';
const MAX = 999;
const valid = n => Number.isInteger(n) && n >= 1 && n <= MAX;

function artifact(revision) {
  if (!valid(revision)) return null;
  const tag = 'v'+BASE+'-preview.'+revision;
  const name = 'FloatingLyrics-'+BASE+'-Preview'+revision+'-win64-Setup.exe';
  const version = '1.0.'+(14+revision); // Preview1's existing NSIS version is 1.0.15.
  return {channel:CHANNEL,revision,version,tag,name,url:ORIGIN+'/releases/download/'+tag+'/'+name,
    page:ORIGIN+'/releases/tag/'+tag,api:API+tag};
}
function revisionFromVersion(version) {
  if (typeof version !== 'string' || !/^1\.0\.[1-9]\d{1,3}$/.test(version)) return null;
  const n = Number(version.split('.')[2])-14;
  return valid(n) ? n : null;
}
function forVersion(version) {return artifact(revisionFromVersion(version));}
function nextArtifact(version) {
  const n=revisionFromVersion(version);
  return n===null ? null : artifact(n+1);
}
function decode(raw, expected) {
  if (!expected || raw?.draft !== false || raw?.prerelease !== true ||
      raw.tag_name !== expected.tag || raw.html_url !== expected.page) {
    throw Error('拒绝了不属于这个预览通道的发布。');
  }
  const assets=Array.isArray(raw.assets) ? raw.assets.filter(a=>a?.name===expected.name) : [];
  const a=assets[0];
  if (assets.length!==1 || a.state!=='uploaded' || a.browser_download_url!==expected.url ||
      !Number.isSafeInteger(a.size) || a.size<128 || a.size>300*1024*1024 ||
      !/^sha256:[a-f0-9]{64}$/.test(a.digest||'')) {
    throw Error('下一版预览没有完整的官方安装包校验信息。');
  }
  return Object.freeze({...expected,update:true,size:a.size,hash:a.digest.slice(7)});
}
function field(ini, name) {
  const result=[...ini.matchAll(new RegExp('^'+name+'=([^\\r\\n]*)\\r?$','gmi'))];
  return result.length===1 ? result[0][1] : null;
}
function installed({platform,arch,packaged,exe,local,userData,appVersion,info,ini}) {
  if (platform!=='win32'||arch!=='x64'||!packaged||typeof exe!=='string'||typeof local!=='string'||
      typeof userData!=='string'||typeof ini!=='string'||!path.win32.isAbsolute(local)) return null;
  const p=artifact(info?.previewRevision);
  if (!p||p.revision<2||info.channel!==CHANNEL||info.previewUpdater!=='github-preview-tags-v1'||
      info.previewTag!==p.tag||info.previewInstallVersion!==p.version||
      info.arch!=='win32-x64'||info.version!==BASE||appVersion!==BASE||
      info.source!==null||info.source_ref!==null||
      !/^[a-f0-9]{40}$/.test(info.commit||'')||
      field(ini,'Commit')!==info.commit||field(ini,'Family')!==FAMILY||field(ini,'Version')!==p.version) return null;
  const normal=s=>path.win32.resolve(s).toLowerCase();
  if (normal(exe)!==normal(path.win32.join(local,'Programs',PROGRAM,'engine','FloatingLyrics.exe')) ||
      normal(userData)!==normal(path.win32.join(local,PROGRAM))) return null;
  return p;
}
module.exports={CHANNEL,PROGRAM,artifact,forVersion,nextArtifact,decode,installed};
