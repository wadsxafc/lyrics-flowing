'use strict';
// Only verified ready packages get a visible prompt. A download is never consent.
function stablePrompt({updater,show,visible=()=>true,saveDismissed=()=>{},dismissed='',log=()=>{}}) {
  const shown=new Set();
  let presenting=false,manual=false,stopped=false;
  function match(a,b) {
    return a?.version===b?.version && a?.hash===b?.hash && a?.size===b?.size && a?.url===b?.url;
  }
  async function present(explicit=false) {
    if(stopped||presenting||!updater.canInstall||!visible()||(!explicit&&(manual||!updater.enabled)))return false;
    const release=updater.ready?.release;
    if(!release||(!explicit&&(dismissed===release.version||shown.has(release.version))))return false;
    // Do not stack dialogs, even when the last download progress notification
    // and its completion are delivered in the same turn.
    presenting=true;shown.add(release.version);
    try {
      const answer=await show({
        type:'info',title:'浮词更新',message:'浮词 '+release.version+' 可以更新',
        buttons:['立即更新','稍后'],defaultId:1,cancelId:1,noLink:true,
      });
      if(stopped)return false;
      if(answer.response!==0) {
        dismissed=release.version;
        saveDismissed(dismissed);
        return false;
      }
      // The click approves this exact ready artifact, not a later check, a
      // replacement under the same tag, or an executable selected by a user.
      if(!updater.canInstall||!match(release,updater.ready?.release))return false;
      return await updater.install();
    } catch(error) {
      log('update-prompt-failed',error?.name||'Error');
      return false;
    } finally{presenting=false;}
  }
  const stateChanged=()=>{if(!manual)void present();};
  updater.on('state',stateChanged);
  async function check() {
    if(stopped||presenting||manual||updater.installing||updater.handoff)return false;
    manual=true;
    try {
      if(updater.job)await updater.job;
      else if(!updater.canInstall)await updater.check();
      return await present(true);
    } finally{manual=false;}
  }
  return {
    check,showReady:()=>present(),
    item:()=>({label:'检查更新',enabled:!stopped&&!presenting&&!manual&&!updater.installing&&!updater.handoff,click:()=>void check()}),
    dispose:()=>{stopped=true;updater.off('state',stateChanged);},
  };
}
module.exports={stablePrompt};
