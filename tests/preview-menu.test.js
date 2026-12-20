'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {EventEmitter}=require('node:events'),{Readable}=require('node:stream'),{createHash}=require('node:crypto');
const {previewMenu,attachUpdater}=require('../backend/update-menu');
const preview=require('../backend/preview-update');
const labels=m=>m.submenu.map(x=>x.label);

test('Preview projects just the action for each stage and one safe handoff fallback',()=>{
  let canceled=0,opened=0,copied=0,toggled;
  const updater={state:{phase:'idle'},enabled:true,check(){},cancel:()=>canceled++,copyVerifiedFolder:()=>copied++,
    setEnabled:x=>{toggled=x;},canInstall:false,canReveal:false};
  const view=(phase,extra)=>{updater.state={phase,...extra};const item=previewMenu(updater,'预览 3',()=>opened++);
    assert.equal(item.label,'版本与更新');return item;};
  let item=view('current');assert.deepEqual(labels(item),['当前 预览 3','检查更新','更新设置']);
  item.submenu.at(-1).submenu[0].click({checked:false});assert.equal(toggled,false);
  updater.enabled=false;assert.match(labels(view('idle')).at(-1),/自动下载已关闭/);
  assert.deepEqual(labels(view('checking')),['检查中…']);
  item=view('downloading',{percent:40});assert.deepEqual(labels(item),['下载中 40%','取消下载']);
  item.submenu[1].click();assert.equal(canceled,1);
  assert.deepEqual(labels(view('ready')),['正在准备更新…']);
  updater.canInstall=true;
  item=view('ready');assert.equal(item.submenu[0].label,'安装更新');item.submenu[0].click();assert.equal(opened,1);
  updater.canInstall=false;
  assert.deepEqual(labels(view('launching')),['等待 Windows 确认…']);
  updater.canReveal=true;
  for(const phase of ['shell-pending','shell-late']) {
    item=view(phase);assert.deepEqual(labels(item),['请查看 Windows 提示','复制更新文件夹']);
  }
  item.submenu.at(-1).click();assert.equal(copied,1);assert.equal(opened,1);
  assert.deepEqual(labels(view('shell-pending',{folderCopied:true})),['已复制更新文件夹','复制更新文件夹']);
  updater.canInstall=true;
  assert.deepEqual(labels(view('shell-error')),['Windows 未打开更新','安装更新','复制更新文件夹']);
  assert.deepEqual(labels(view('error',{error:'连接 GitHub 超时。'})),['连接 GitHub 超时。','检查更新']);
});

for(const revision of [3,4]) test(`installed Preview ${revision} shows the current number and handles only the next update`,async t=>{
  const current=preview.artifact(revision),next=preview.artifact(revision+1),commit='a'.repeat(40);
  assert.equal(next.tag,`v1.0.15-preview.${revision+1}`);
  assert.equal(next.name,`FloatingLyrics-1.0.15-Preview${revision+1}-win64-Setup.exe`);
  assert.equal(current.version,`1.0.${revision+14}`);
  const local=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'fici-preview-menu-'));
  const home=path.join(local,'Programs','FloatingLyrics-Preview'), exe=path.join(home,'engine','FloatingLyrics.exe');
  const platform=Object.getOwnPropertyDescriptor(process,'platform'),arch=Object.getOwnPropertyDescriptor(process,'arch');
  const oldLocal=process.env.LOCALAPPDATA;let api;
  t.after(async()=>{api?.dispose();Object.defineProperty(process,'platform',platform);Object.defineProperty(process,'arch',arch);
    if(oldLocal===undefined)delete process.env.LOCALAPPDATA;else process.env.LOCALAPPDATA=oldLocal;
    await fs.rm(local,{recursive:true,force:true});});
  // Exercise the actual eligibility/Updater path, with a temporary receipt, no real Windows profile or Shell.
  Object.defineProperty(process,'platform',{...platform,value:'win32'});
  Object.defineProperty(process,'arch',{...arch,value:'x64'});process.env.LOCALAPPDATA=local;
  await fs.mkdir(path.dirname(exe),{recursive:true});
  await fs.writeFile(path.join(home,'build-info.json'),JSON.stringify({commit,version:'1.0.15',arch:'win32-x64',source:null,source_ref:null,
    channel:current.channel,previewRevision:current.revision,previewTag:current.tag,previewInstallVersion:current.version,previewUpdater:'github-preview-tags-v1'}));
  await fs.writeFile(path.join(home,'.fici-install.ini'),'[Package]\r\nCommit='+commit+'\r\nFamily=wadsxafc/lyrics-flowing/windows-preview-x64\r\nVersion='+current.version+'\r\n');
  const pe=Buffer.alloc(320);pe.write('MZ');pe.writeUInt32LE(80,60);pe.writeUInt32LE(0x4550,80);pe.writeUInt16LE(0x14c,84);
  const raw={draft:false,prerelease:true,tag_name:next.tag,html_url:next.page,assets:[{name:next.name,state:'uploaded',
    browser_download_url:next.url,size:pe.length,digest:'sha256:'+createHash('sha256').update(pe).digest('hex')}]};
  const requests=[],options=[],opens=[],clipboard=[],saved=[],choices=[1,0];let quits=0;
  const electron={app:{getVersion:()=> '1.0.15',getPath:key=>key==='exe'?exe:path.join(local,'FloatingLyrics-Preview'),isPackaged:true},
    net:{request({url}){
      assert.ok([next.api,next.url].includes(url));requests.push(url);
      const req=new EventEmitter();req.setHeader=()=>{};req.abort=()=>req.emit('abort');
      req.end=()=>queueMicrotask(()=>{const body=Readable.from([url===next.api?Buffer.from(JSON.stringify(raw)):pe]);
        Object.assign(body,{statusCode:200,headers:{'content-type':[url===next.api?'application/json':'application/octet-stream']}});
        req.emit('response',body);});return req;
    }},session:{fromPartition:name=>{assert.equal(name,'floating-lyrics-preview-updates');return {}; }},
    dialog:{async showMessageBox(opt){options.push(opt);return {response:choices.shift()};}},
    clipboard:{writeText:x=>clipboard.push(x)},shell:{openPath(x){opens.push(x);return 'Windows refused fixture';},
      showItemInFolder(){assert.fail('Preview should not queue another Shell operation');}}};
  api=attachUpdater({electron,refresh(){},notify(){},quit:()=>quits++,prefs:{enabled:true,lastChecked:0},save:(...args)=>saved.push(args)});
  const menu=()=>api.item().submenu;
  const choose=name=>{const item=menu().find(x=>x.label===name);assert.ok(item?.click,name);item.click();};
  async function until(check) {
    for(let i=0;i<160;i++){if(check())return;await new Promise(r=>setTimeout(r,10));}
    assert.fail('expected update state was not reached');
  }
  assert.deepEqual(labels(api.item()),[`当前 预览 ${revision}`,'检查更新','更新设置']);
  menu().at(-1).submenu[0].click({checked:false});assert.equal(saved.at(-1)[0],false);
  assert.match(menu().at(-1).label,/已关闭/);choose('检查更新');
  await until(()=>menu()[0].label==='安装更新');assert.deepEqual(requests,[next.api,next.url]);assert.deepEqual(opens,[]);
  choose('安装更新');await until(()=>options.length===1&&menu()[0].label==='安装更新');
  assert.deepEqual(options[0].buttons,['安装更新','稍后']);assert.equal(options[0].defaultId,1);assert.equal(options[0].cancelId,1);
  assert.match(options[0].detail,/未签名.*Windows/);assert.deepEqual(opens,[]);assert.equal(requests.length,2);
  choose('安装更新');await until(()=>menu().some(x=>x.label==='复制更新文件夹'));
  assert.equal(opens.length,1);assert.equal(quits,0);assert.equal(requests.length,3);
  assert.match(await fs.readFile(opens[0]+':Zone.Identifier','ascii'),/^\[ZoneTransfer\]\r\nZoneId=3\r\nHostUrl=https:\/\//);
  choose('复制更新文件夹');await until(()=>clipboard.length===1);
  assert.equal(clipboard[0],path.dirname(opens[0]));assert.equal(requests.length,4);assert.equal(opens.length,1);assert.equal(quits,0);
});
