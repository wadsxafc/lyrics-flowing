'use strict';
const path=require('node:path');
const fs=require('node:fs');
const {Readable}=require('node:stream');
const {ORIGIN,RELEASES,Updater,managedInstall,INTERVAL}=require('./verified-update');
const previewPolicy=require('./preview-update');
const {stablePrompt}=require('./stable-update-prompt');
const {stableInstaller,pruneStaleRuns}=require('./stable-installer');
const LAUNCH_FRESHNESS=45_000;

// Use Chromium's ordinary system proxy and certificate validation, without using the
// browsing session/cookies. We create each request ourselves so the OS transport cannot
// automatically follow even one unvalidated redirect.
function chromeGet(net, session) {
  return (url,init)=>new Promise((resolve,reject)=>{
    if(init.signal.aborted){reject(init.signal.reason);return;}
    const req=net.request({method:'GET',url,session,redirect:'manual',credentials:'omit',useSessionCookies:false,cache:'no-store',referrerPolicy:'no-referrer'});
    let settled=false;
    function stop(){req.abort();if(!settled){settled=true;reject(init.signal.reason||new Error('cancelled'));}}
    init.signal.addEventListener('abort',stop,{once:true});
    const clean=()=>init.signal.removeEventListener('abort',stop);
    for(const [k,v] of Object.entries(init.headers)) req.setHeader(k,v);
    req.on('login',(auth,reply)=>reply()); // never send credentials, even to a proxy
    req.once('error',e=>{clean();if(!settled){settled=true;reject(e);}});
    req.once('abort',()=>{clean();if(!settled){settled=true;reject(new Error('cancelled'));}});
    req.once('redirect',(status,_method,next)=>{
      if(settled)return;settled=true;clean();
      // No followRedirect(). Body is deliberately absent.
      resolve({status,url,headers:new Headers({'location':next}),body:null});req.abort();
    });
    req.once('response',res=>{
      if(settled)return;settled=true;
      res.once('end',clean);res.once('close',clean);
      const h=new Headers();for(const [k,values] of Object.entries(res.headers))for(const value of [].concat(values??[]))h.append(k,value);
      resolve({status:res.statusCode,url,headers:h,body:Readable.toWeb(res)});
    });
    req.end();
  });
}

function readIdentity(engine) {
  try {
    const dir=path.resolve(path.dirname(engine),'..');const info=JSON.parse(fs.readFileSync(path.join(dir,'build-info.json'),'utf8'));
    const ini=fs.readFileSync(path.join(dir,'.fici-install.ini'),'utf8').replace(/\0/g,'');
    return {info,ini,commit:info.commit,expected:info.source===ORIGIN&&info.source_ref===info.commit&&info.arch==='win32-x64',marker:/^Commit=([a-f0-9]{40})\s*$/mi.exec(ini)?.[1]};
  } catch{return {};}
}
// A compact view of the Preview updater. It never changes the update policy,
// authorizes installation, runs a shell command, or changes the formal menu.
function previewMenu(updater, current, install, asking=false) {
  const s=updater.state;
  const status=label=>({label,enabled:false});
  const action=(label,click)=>({label,click});
  const installUpdate=()=>action('安装更新',()=>void install());
  const check=()=>action('检查更新',()=>void updater.check());
  const settings=()=>({label:updater.enabled?'更新设置':'更新设置（自动下载已关闭）',submenu:[{
    label:'自动下载更新',type:'checkbox',checked:updater.enabled,click:i=>updater.setEnabled(i.checked),
  }]});
  let submenu;
  switch(s.phase){
    case 'checking': submenu=[status('检查中…')];break;
    case 'downloading':
      submenu=[status('下载中 '+s.percent+'%'),action('取消下载',()=>updater.cancel())];break;
    case 'ready':
      submenu=asking||!updater.canInstall?[status('正在准备更新…')]:[installUpdate(),settings()];break;
    case 'launching': submenu=[status('等待 Windows 确认…')];break;
    case 'shell-pending':case 'shell-late':case 'shell-error':case 'folder-shown':case 'folder-copied': {
      const copied=s.folderCopied||s.phase==='folder-copied';
      submenu=[status(copied?'已复制更新文件夹':s.phase==='shell-error'?'Windows 未打开更新':'请查看 Windows 提示')];
      if(!asking&&updater.canInstall)submenu.push(installUpdate());
      // Do not queue an Explorer open behind the same pending Windows Shell.
      // Copy only a revalidated folder; it neither starts nor approves Setup.
      if(updater.canReveal)submenu.push(action('复制更新文件夹',()=>void updater.copyVerifiedFolder()));
      break;
    }
    case 'error': submenu=[status(s.error||'更新未完成'),check()];break;
    default: submenu=[status('当前 '+current),check(),settings()];
  }
  return {label:'版本与更新',submenu};
}

function attachUpdater({electron,refresh,notify,quit,prefs,save,disabledForRun=false,formalInApp=false,visible,saveDismissed,log}) {
  const {app,shell,clipboard,dialog,net,session}=electron;
  const appVersion=app.getVersion(),exe=app.getPath('exe'),local=process.env.LOCALAPPDATA;
  const id=readIdentity(exe);
  const preview=!disabledForRun&&id.info?.channel===previewPolicy.CHANNEL&&previewPolicy.installed({
    platform:process.platform,arch:process.arch,packaged:app.isPackaged,exe,local,
    userData:app.getPath('userData'),appVersion,info:id.info,ini:id.ini});
  const current=preview?preview.version:appVersion;
  const installed=!!preview||(!disabledForRun&&managedInstall(process.platform,process.arch,app.isPackaged,exe,local,id.commit,id.expected,id.marker));
  const label=version=>preview?'预览 '+previewPolicy.forVersion(version)?.revision:version;
  const formal=!!(formalInApp&&installed&&!preview);
  const installDriver=formal?stableInstaller({exe,local,commit:id.commit,current,log}):null;
  const updater=new Updater({current,installed,previewChannel:!!preview,
    get:installed?chromeGet(net,session.fromPartition(preview?'floating-lyrics-preview-updates':'floating-lyrics-official-updates',{cache:false})):undefined,
    cache:local?path.join(local,preview?'FloatingLyrics-PreviewUpdateCache':'FloatingLyrics-UpdateCache'):null,
    open:p=>shell.openPath(p),reveal:p=>shell.showItemInFolder(p),copyFolder:p=>clipboard.writeText(p),
    quit,installDriver,updateLog:log,enabled:prefs.enabled,lastChecked:prefs.lastChecked,save});
  const timers=[];let notice='',asking=false;
  // Preview keeps its independent revision/channel/UI. The installed formal
  // application opts into the same single-control UI on each actual launch.
  const prompt=formal?stablePrompt({updater,show:options=>dialog.showMessageBox(options),
    dismissed:prefs.dismissed,visible,saveDismissed,log}):null;
  updater.on('state',s=>{refresh();if(s.phase==='ready'&&s.latest!==notice){notice=s.latest;notify(s.latest);}});
  if(installed){
    timers.push(setTimeout(()=>updater.startup(formal?LAUNCH_FRESHNESS:INTERVAL),formal?650:20000));
    if(!preview)timers.push(setTimeout(()=>require('./program-backups').pruneProgramBackups({programs:path.join(local,'Programs'),current}).catch(()=>{}),150000));
    if(formal)timers.push(setTimeout(()=>pruneStaleRuns(path.join(local,'FloatingLyrics-UpdateCache')).catch(()=>{}),45_000));
    timers.push(setInterval(()=>updater.tick(),INTERVAL));
    for(const t of timers)t.unref?.();
  }
  async function restart() {
    if(asking||!updater.canInstall) return; asking=true;
    try {
      const {version,size}=updater.ready.release;
      const r=await dialog.showMessageBox(preview?{
        type:'info',title:'安装更新',message:'安装浮词 '+label(version)+'？',
        detail:'更新文件已校验，但未签名。请查看 Windows 的发布者和安全提示，再完成安装。歌词和设置会保留。',
        buttons:['安装更新','稍后'],defaultId:1,cancelId:1,noLink:true,
      }:{type:'info',title:'浮词更新',message:'安装浮词 '+label(version)+'？',
        detail:'官方 GitHub 安装包已核对大小（'+(size/1024/1024).toFixed(1)+' MiB）和 SHA-256。SHA-256 不是 Windows 发行者签名。当前项目未配置签名证书，请以 Windows 的发布者和安全提示为准。安装器打开后浮词会退出，个人歌词和设置会保留。',
        buttons:['安装并重启','稍后'],defaultId:1,cancelId:1,noLink:true});
      if(r.response===0)await updater.install();
    } finally {asking=false;}
  }
  return {
    dispose(){for(const t of timers)clearTimeout(t);prompt?.dispose();updater.stop();},
    showReady(){return prompt?.showReady();},
    readyVersion(){return updater.canInstall && updater.state.phase==='ready' ? label(updater.ready.release.version) : null;},
    item(){
      if(preview)return previewMenu(updater,label(current),restart,asking);
      if(prompt)return prompt.item();
      if(formalInApp&&!installed)return null;
      const s=updater.state;const labels={idle:'尚未检查',checking:'正在检查…',current:preview?'暂无下一版预览':'已是最新正式版',ahead:'本机版本更新，不会降级',downloading:'正在下载 '+s.percent+'%',ready:'已下载并校验',error:s.error,launching:'正在打开 Windows 安装器…',
        'shell-error':'Windows 未打开安装包 · 浮词仍在运行',
        'shell-pending':'Windows 暂未确认打开 · 请先查看系统提示',
        'shell-late':'Windows 已回应 · 请处理系统提示；如需退出可关闭浮词窗口',
        'folder-shown':'已请求资源管理器显示安装包','folder-copied':'已复制安装包所在文件夹路径'};
      const updates=[];
      if(installed) {
        updates.push({label:(labels[s.phase]||'尚未检查')+(s.folderCopied?' · 已复制文件夹路径':''),enabled:false});
        if(updater.canInstall)updates.push({label:preview?'打开 '+label(s.latest)+' 安装器…':(s.phase==='ready'?'安装 ':'重试安装 ')+s.latest+' 并重启…',click:()=>void restart()});
        if(preview&&updater.job)updates.push({label:'取消本次下载',click:()=>updater.cancel()});
        if(updater.canReveal) {
          updates.push({label:'在文件夹中显示已校验安装包',click:()=>void updater.reveal()});
          updates.push({label:'复制安装包所在文件夹路径',click:()=>void updater.copyVerifiedFolder()});
        }
        updates.push({label:'检查并下载更新',enabled:!updater.job&&!updater.installing&&!updater.handoff&&s.phase!=='ready',click:()=>void updater.check()});
        updates.push({label:'自动检查并下载',type:'checkbox',checked:updater.enabled,click:i=>updater.setEnabled(i.checked)});
      }else updates.push({label:'非正式安装目录 · 不会自动安装',enabled:false});
      updates.push({label:preview?'复制预览下载页':'复制官方下载页',click:()=>clipboard.writeText(preview?(previewPolicy.forVersion(s.latest)?.page||preview.page):RELEASES)});
      return {label:s.phase==='ready'?'更新已就绪 · '+label(s.latest):'版本与更新',submenu:[{label:'当前 '+label(current)+(installed?' · 安装版':''),enabled:false},
        ...(s.latest&&(!preview||s.latest!==current)?[{label:(s.cached?'上次查到 ':preview?'可用 ':'官方最新 ')+label(s.latest),enabled:false}]:[]),...updates]};
    }
  };
}
module.exports={chromeGet,readIdentity,attachUpdater,previewMenu,LAUNCH_FRESHNESS};
