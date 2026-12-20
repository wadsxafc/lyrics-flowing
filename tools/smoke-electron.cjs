'use strict';
// Native app window, renderer right-click, IPC and Electron MenuItems.
// The popup itself is captured so real menu items can be clicked in headless CI.
const { _electron } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const root = path.resolve(__dirname,'..');
const executablePath = process.env.ELECTRON_PATH || require('electron');
const sample=path.join(root,'assets','demo','long-line.lrc');
const input=fs.readFileSync(sample);
const fixture=JSON.parse(fs.readFileSync(path.join(root,'assets','demo','lyrics.json'),'utf8')).lines;
const original=fixture[0].text;
const expected=require('../backend/lyrics').parseLrc(input.toString(),{durationMs:40000}).lines[1].text;
const squash = text=>text.replace(/\s+/g,'');

async function session(profile,state,callback, at=6500) {
  const headless=!!process.env.ELECTRON_HEADLESS;
  const entry=headless ? path.join(root,'tools','fixtures','native-cover-demo.cjs') : root;
  const app=await _electron.launch({executablePath,args:[entry,'--demo','--demo-state='+state,
    '--demo-at='+at,'--layout=edge','--size=920x560','--profile='+profile,
    ...(headless ? ['--ozone-platform=headless','--disable-gpu'] : [])],timeout:30000});
  try {
    await app.evaluate(({Menu,dialog,clipboard})=>{
      Menu.prototype.popup=function(){globalThis.__fixtureMenu=this;};
      globalThis.__fixtureClipboardWrites=0;
      clipboard.writeText=()=>{globalThis.__fixtureClipboardWrites++;};
      dialog.showOpenDialog=async()=>({canceled:!globalThis.__fixtureFile,filePaths:globalThis.__fixtureFile?[globalThis.__fixtureFile]:[]});
      dialog.showMessageBox=async(...a)=>{globalThis.__fixtureMessage=a.at(-1).message;return {response:0};};
    });
    const page=await app.firstWindow();
    const errors=[]; page.on('pageerror',e=>errors.push(e.message));
    await page.waitForLoadState('domcontentloaded');
    await page.waitForFunction(()=>!!document.querySelector('#lyricsLayer .txt.base'));
    async function readMenu() {
      return app.evaluate(()=>{
        const menu=globalThis.__fixtureMenu;
        const map=items=>(items||[]).filter(item=>item.type!=='separator').map(item=>({
          label:item.label, checked:!!item.checked, children:map(item.submenu?.items),
        }));
        return menu ? map(menu.items) : null;
      });
    }
    async function openMenu() {
      await app.evaluate(()=>{globalThis.__fixtureMenu=null;});
      await page.locator('#app').click({button:'right',position:{x:80,y:120}});
      for(let i=0;i<100;i++){
        const menu=await readMenu();
        if(menu?.length) return menu;
        await new Promise(resolve=>setTimeout(resolve,20));
      }
      assert.fail('native context menu missing');
    }
    async function action(parts,filename=null) {
      await app.evaluate(async (_,{parts,filename})=>{
        globalThis.__fixtureFile=filename;
        let menu=globalThis.__fixtureMenu;
        let item;
        for (const part of parts) {
          item=menu?.items.find(i=>i.label===part || String(i.label).startsWith(part+' · '));
          menu=item?.submenu;
        }
        if(!item?.enabled) throw Error('menu path absent or disabled: '+parts.join(' > '));
        await item.click();
      },{parts,filename});
    }
    async function shows(line) {
      await page.waitForFunction(s=>Array.from(document.querySelectorAll('#lyricsLayer .txt.base'),n=>n.textContent).join('').replace(/\s+/g,'')===s,squash(line));
    }
    await callback({page,openMenu,readMenu,action,shows,app,headless});
    assert.deepEqual(errors,[]);
    assert.equal(await app.evaluate(()=>globalThis.__fixtureClipboardWrites),0);
  } finally { await app.close(); }
}
const song=m=>m.find(i=>i.label==='本曲歌词');
const rowLabels=items=>(items||[]).map(x=>x.label);
const songLabels=m=>rowLabels(song(m)?.children);
const appearance=['窗口置顶','封面清晰度','歌词布局','本曲歌词','版本与更新','退出浮词'];

test('right-click: compact actions still import, persist and restore a local LRC', {timeout:110000},async t=>{
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'fici-menu-native-'));
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  const out=process.env.SCREENSHOT_DIR;
  if (out) fs.mkdirSync(out,{recursive:true});
  await session(temp,'paused',async({page,openMenu,action,shows})=>{
    await shows(original);
    const menu=await openMenu();
    assert.deepEqual(rowLabels(menu),appearance);
    assert.deepEqual(songLabels(menu),['使用本地 LRC…','对齐时间']);
    assert.doesNotMatch(JSON.stringify(menu),/诊断|剪贴板/);
    await action(['本曲歌词','使用本地 LRC…']); await shows(original);
    await openMenu(); await action(['本曲歌词','使用本地 LRC…'],sample); await shows(expected);
    assert.equal(await page.locator('#lyricsLayer .txt.base').count(),7);
    assert.equal(await page.locator('.token-float').first().evaluate(n=>getComputedStyle(n).filter),'none');
    assert.equal(await page.locator('.token-float').first().evaluate(n=>getComputedStyle(n).animationPlayState),'paused');
    if(out)await page.screenshot({path:path.join(out,'desktop-local-lyrics.png')});
    assert.deepEqual(songLabels(await openMenu()),['使用本地 LRC…','恢复自动匹配','对齐时间']);
  });
  await session(temp,'paused',async({openMenu,action,shows})=>{
    await shows(expected);
    assert.ok(songLabels(await openMenu()).includes('恢复自动匹配'));
    await action(['本曲歌词','恢复自动匹配']); await shows(original);
    assert.ok(!songLabels(await openMenu()).includes('恢复自动匹配'));
  });
  await session(temp,'idle',async({openMenu})=>{ assert.ok(!song(await openMenu())); });
  assert.deepEqual(fs.readFileSync(sample),input);
});

test('right-click: per-song adjustment leaves audio position alone and survives a restart', {timeout:80000},async t=>{
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'fici-menu-native-'));
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  const at=fixture[1].start-60;
  const settings=page=>page.evaluate(async()=> (await window.lyricWindow.getInitialState()).player);
  await session(temp,'paused',async({page,openMenu,action,shows})=>{
    await shows(fixture[0].text);
    const initial=song(await openMenu()).children.find(x=>x.label==='对齐时间');
    assert.deepEqual(rowLabels(initial.children),['歌词提前 0.1 秒','歌词延后 0.1 秒']);
    await action(['本曲歌词','对齐时间','歌词提前 0.1 秒']); await shows(fixture[1].text);
    const state=await settings(page);
    assert.equal(state.positionMs,at); assert.equal(state.lyricAdvanceMs,100);
    const offset=song(await openMenu()).children.find(x=>x.label==='对齐时间 · 提前 0.1 秒');
    assert.ok(rowLabels(offset.children).includes('恢复原时间'));
  },at);
  await session(temp,'paused',async({page,openMenu,action,shows})=>{
    await shows(fixture[1].text); await openMenu();
    await action(['本曲歌词','对齐时间','恢复原时间']); await shows(fixture[0].text);
    const state=await settings(page);
    assert.equal(state.positionMs,at); assert.equal(state.lyricAdvanceMs,0);
  },at);
});

test('Alt+M and right-click open the same live menu with no permanent button or badge', {timeout:65000},async t=>{
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'fici-menu-native-'));
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  await session(temp,'paused',async({page,openMenu,readMenu,action,app})=>{
    assert.equal(await page.locator('#windowMenu, .window-menu, [data-update-ready]').count(),0);
    assert.equal(await page.locator('.window-drag').evaluate(el=>getComputedStyle(el).getPropertyValue('app-region')||
      getComputedStyle(el).getPropertyValue('-webkit-app-region')),'drag');
    const right=await openMenu();
    const updater=right.find(i=>i.label==='版本与更新');
    assert.ok(rowLabels(updater?.children).some(x=>x.startsWith('当前 ')));
    assert.ok(rowLabels(updater?.children).includes('复制官方下载页'));
    assert.doesNotMatch(JSON.stringify(right),/隐藏到托盘|显示浮词|诊断/);
    await app.evaluate(()=>{globalThis.__fixtureMenu=null;}); await page.keyboard.press('Alt+m');
    await expectMenu(); assert.deepEqual(await readMenu(),right);
    await action(['窗口置顶']);
    await app.evaluate(()=>{globalThis.__fixtureMenu=null;}); await page.keyboard.press('Alt+m'); await expectMenu();
    assert.ok((await readMenu()).find(x=>x.label==='窗口置顶').checked);
    await action(['封面清晰度','清晰']); await page.waitForFunction(()=>document.body.dataset.backdrop==='sharp');
    await openMenu();await action(['歌词布局','集中']);await page.waitForFunction(()=>document.body.dataset.lyricLayout==='center');
    if(process.env.SCREENSHOT_DIR)await page.screenshot({path:path.join(process.env.SCREENSHOT_DIR,'window-menu.png')});
    async function expectMenu(){for(let i=0;i<75;i++){if(await readMenu())return;await new Promise(r=>setTimeout(r,20));}assert.fail('window control did not open menu');}
  });
});
