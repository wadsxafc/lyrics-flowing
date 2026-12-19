'use strict';
// Optional desktop integration, not part of dependency-free npm test.
// Requires a graphical session, Electron and Playwright's Electron driver.
// ELECTRON_PATH and PLAYWRIGHT_MODULE may point to separate test installations.
const { _electron } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const root = path.resolve(__dirname,'..');
const executablePath = process.env.ELECTRON_PATH || require('electron');
const sample=path.join(root,'assets','demo','long-line.lrc');
const input=fs.readFileSync(sample);
const original=JSON.parse(fs.readFileSync(path.join(root,'assets','demo','lyrics.json'),'utf8')).lines[0].text;
const expected=require('../backend/lyrics').parseLrc(input.toString(),{durationMs:40000}).lines[1].text;
const squash = text=>text.replace(/\s+/g,'');
async function session(profile,state,callback, at=6500) {
  const app=await _electron.launch({ executablePath, args:[root,'--demo','--demo-state='+state,
    '--demo-at='+at,'--layout=edge','--size=920x560','--profile='+profile,
    ...(process.env.ELECTRON_HEADLESS ? ['--ozone-platform=headless','--disable-gpu','--screenshot='+path.join(profile,'fixture.png'),'--screenshot-delay=120000'] : [])],timeout:30000 });
  try {
    await app.evaluate(({Menu,dialog,clipboard})=>{
      // Exercise the real contextmenu + IPC and built native MenuItems. Replace
      // only OS-specific blocking popups; never show or inspect a real folder.
      Menu.prototype.popup=function(){globalThis.__fixtureMenu=this;};
      clipboard.writeText=text=>{globalThis.__fixtureClipboard=text;};
      dialog.showOpenDialog=async()=>({canceled:!globalThis.__fixtureFile,filePaths:globalThis.__fixtureFile?[globalThis.__fixtureFile]:[]});
      dialog.showMessageBox=async(...a)=>{globalThis.__fixtureMessage=a.at(-1).message;return {response:0};};
    });
    const page=await app.firstWindow(); await page.waitForLoadState('domcontentloaded');
    await page.waitForFunction(()=>!!document.querySelector('#lyricsLayer .txt.base'));
    const errors=[];page.on('pageerror',e=>errors.push(e.message));
    async function openMenu() {
      await app.evaluate(()=>{globalThis.__fixtureMenu=null;});
      await page.locator('#app').click({button:'right',position:{x:80,y:120}});
      // Main-process IPC receives the true renderer contextmenu asynchronously.
      let menu;
      for (let i=0;i<100;i++) {
        menu=await app.evaluate(()=>{
          const m=globalThis.__fixtureMenu?.items.find(i=>i.label==='本曲歌词');
          return m ? {enabled:m.enabled,restore:m.submenu.items[1].enabled} : null;
        });
        if(menu) return menu;
        await new Promise(resolve=>setTimeout(resolve,20));
      }
      assert.fail('native context menu missing');
    }
    async function action(index,filename) {
      await app.evaluate(async (_,{index,filename})=>{
        globalThis.__fixtureFile=filename; const item=globalThis.__fixtureMenu.items.find(i=>i.label==='本曲歌词').submenu.items[index];
        if(!item.enabled) throw Error('disabled menu action');
        await item.click();
      },{index,filename});
    }
    async function shows(line) {
      await page.waitForFunction(s=>Array.from(document.querySelectorAll('#lyricsLayer .txt.base'),n=>n.textContent).join('').replace(/\s+/g,'')===s,squash(line));
    }
    await callback(page,openMenu,action,shows,app);
    assert.deepEqual(errors,[]);
  } finally { await app.close(); }
}

test('desktop right-click → import → persist across restart → restore; disabled without a song', {timeout:110000},async t=>{
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'floating-desktop-')); t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  const out=process.env.SCREENSHOT_DIR;
  if (out) fs.mkdirSync(out,{recursive:true});
  await session(temp,'paused',async(page,menu,action,shows)=>{
    await shows(original);assert.deepEqual(await menu(),{enabled:true,restore:false});
    await action(0,null);await shows(original); // cancelled native chooser changes nothing
    await menu();await action(0,sample);await shows(expected);
    assert.equal(await page.locator('#lyricsLayer .txt.base').count(),7);
    assert.equal(await page.locator('.token-float').first().evaluate(n=>getComputedStyle(n).filter),'none');
    assert.equal(await page.locator('.token-float').first().evaluate(n=>getComputedStyle(n).animationPlayState),'paused');
    await page.waitForTimeout(1000);
    if(out)await page.screenshot({path:path.join(out,'desktop-local-lyrics.png')});
    assert.deepEqual(await menu(),{enabled:true,restore:true});
  });
  await session(temp,'paused',async(page,menu,action,shows)=>{
    await shows(expected);assert.deepEqual(await menu(),{enabled:true,restore:true});
    await action(1,null);await shows(original);assert.deepEqual(await menu(),{enabled:true,restore:false});
  });
  await session(temp,'idle',async(page,menu)=>{assert.deepEqual(await menu(),{enabled:false,restore:false});});
  assert.deepEqual(fs.readFileSync(sample),input);
});


test('real context menu shifts one song, keeps the audio clock, restores across restart, and copies four safe fields', {
  timeout:80000,
},async t=>{
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'floating-alignment-menu-'));
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  const fixture=JSON.parse(fs.readFileSync(path.join(root,'assets','demo','lyrics.json'),'utf8')).lines;
  const at=fixture[1].start-60;
  const menuAdjust=async(app,index)=>app.evaluate(async (_,index)=>{
    const song=globalThis.__fixtureMenu.items.find(i=>i.label==='本曲歌词');
    const item=song.submenu.items.find(i=>i.label==='对齐时间').submenu.items[index];
    assertUsable(item);
    await item.click();
    function assertUsable(item){if(!item?.enabled) throw Error('alignment item is disabled');}
  },index);
  await session(temp,'paused',async(page,menu,_action,shows,app)=>{
    await shows(fixture[0].text);await menu();
    assert.equal(await app.evaluate(()=>globalThis.__fixtureClipboard || ''),'');
    await menuAdjust(app,1); // +100ms, display next line now
    await shows(fixture[1].text);
    const state=await page.evaluate(async()=> (await window.lyricWindow.getInitialState()).player);
    assert.equal(state.positionMs,at);
    assert.equal(state.lyricAdvanceMs,100);
    await menu();
    const copied=await app.evaluate(async()=>{
      await globalThis.__fixtureMenu.items.find(i=>i.label==='本曲歌词').submenu.items.find(i=>i.label==='复制对齐诊断').click();
      return globalThis.__fixtureClipboard;
    });
    assert.equal(copied.split('\n').length,5);
    assert.match(copied,/歌词来源：离线演示/);
    assert.doesNotMatch(copied,/夜航|浮词演示|[\/\\]floating-/);
  },at);
  await session(temp,'paused',async(page,menu,_action,shows,app)=>{
    await shows(fixture[1].text);
    await menu();
    await menuAdjust(app,3); // reset keeps playback fixed
    await shows(fixture[0].text);
    const state=await page.evaluate(async()=> (await window.lyricWindow.getInitialState()).player);
    assert.equal(state.positionMs,at);
    assert.equal(state.lyricAdvanceMs,0);
  },at);
});
