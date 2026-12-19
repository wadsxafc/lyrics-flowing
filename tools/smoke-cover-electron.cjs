'use strict';
// Real window, local Demo art, test-only profile, absolutely no online music.
const { _electron }=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const { test }=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'), os=require('node:os'), path=require('node:path');
const executablePath=process.env.ELECTRON_PATH||require('electron');
const root=path.resolve(__dirname,'..');
const profileName='window-state.json';
const key='demo:cover';
const bodyPoint={x:400,y:280};
async function appAt(profile){
  const entry=process.env.ELECTRON_HEADLESS?path.join(root,'tools','fixtures','native-cover-demo.cjs'):root;
  const app=await _electron.launch({executablePath,args:[entry,'--demo','--demo-state=paused','--demo-at=8000','--size=920x560','--profile='+profile,
    ...(process.env.ELECTRON_HEADLESS?['--ozone-platform=headless','--disable-gpu']:[])],timeout:30000});
  const page=await app.firstWindow();
  await page.waitForFunction(()=>Array.from(document.querySelectorAll('img.is-visible')).some(x=>x.naturalWidth>0));
  return {app,page};
}
async function crop(page){
  return page.evaluate(()=>{
    const el=Array.from(document.querySelectorAll('img.is-visible')).find(x=>x.naturalWidth>0);
    return getComputedStyle(el).objectPosition.split(' ').map(parseFloat);
  });
}
function approximately(actual,expected){
  assert.equal(actual.length,expected.length);
  assert.ok(actual.every((n,i)=>Math.abs(n-expected[i])<.002),JSON.stringify({actual,expected}));
}
async function letters(page){
  return (await page.locator('#lyricsLayer .txt.base').allTextContents()).join('');
}
async function saved(profile){
  const pref=path.join(profile,profileName);
  for(let i=0;i<80;i++){
    try{
      const v=JSON.parse(fs.readFileSync(pref,'utf8')).coverPans?.[key];
      if(v)return [v.x,v.y];
    }catch{}
    await new Promise(r=>setTimeout(r,50));
  }
  throw Error('expected a saved native setting in the isolated profile');
}
test('long-press crop survives restart without changing the paused lyric or player position',{timeout:50000},async t=>{
  const profile=fs.mkdtempSync(path.join(os.tmpdir(),'fici-cover-native-'));
  t.after(()=>fs.rmSync(profile,{recursive:true,force:true}));
  const first=await appAt(profile);
  let target;
  try{
    const {page}=first;
    assert.deepEqual(await crop(page),[50,50]);
    const current=await letters(page), start=await page.evaluate(async()=> (await window.lyricWindow.getInitialState()).player.positionMs);
    await page.mouse.move(bodyPoint.x,bodyPoint.y);
    await page.mouse.down();
    await page.waitForTimeout(530);
    await page.mouse.move(bodyPoint.x,bodyPoint.y+100,{steps:8});
    await page.mouse.up();
    target=await saved(profile);
    assert.ok(Math.abs(target[1]-50)>5,JSON.stringify(target));
    approximately(await crop(page),target);
    assert.equal(await letters(page),current);
    assert.equal(await page.evaluate(async()=> (await window.lyricWindow.getInitialState()).player.positionMs),start);
    if(process.env.SCREENSHOT_DIR)await page.screenshot({path:path.join(process.env.SCREENSHOT_DIR,'cover-crop-original-demo.png')});
  }finally{await first.app.close();}
  const second=await appAt(profile);
  try{
    await second.page.waitForFunction(expected=> {
      const el=Array.from(document.querySelectorAll('img.is-visible')).find(x=>x.naturalWidth>0);
      return !!el && getComputedStyle(el).objectPosition.split(' ').map(parseFloat).every((n,i)=> Math.abs(n-expected[i])<.002);
    },target);
    approximately(await crop(second.page),target);
  }finally{await second.app.close();}
});
