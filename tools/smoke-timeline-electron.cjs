'use strict';

// Exercise the real main / PlayerService / preload / renderer via the bridge
// files. Only the Windows signal source is replaced. Optional Linux smoke test.
const { _electron } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'), os=require('node:os'), path=require('node:path');
const {LocalLyricsStore}=require('../backend/local-lyrics');
const {makeSongKey}=require('../backend/player');
const root=path.resolve(__dirname,'..');
const exe=process.env.ELECTRON_PATH || require('electron');
const artist='Ada Example',album='Night Ferry';
const track=(title)=>({title,artist,album});
const sentence=(title,part)=>title+' '+['left the harbour','picked up a red lantern','found the night ferry'][part];
const squash=text=>text.replace(/\s+/g,'');

test('native Electron: seek while playing, paused or minimized, focus snapshots, A→B→C, and OCR', {
  timeout:50000,
  skip: process.platform==='win32'?'uses a POSIX mock bridge (live Windows needs manual testing)':false,
}, async t=>{
  const profile=fs.mkdtempSync(path.join(os.tmpdir(),'floating-timeline-'));
  t.after(()=>fs.rmSync(profile,{recursive:true,force:true}));
  const mockPath=path.join(profile,'mock-media-bridge');
  fs.writeFileSync(mockPath,'#!/bin/sh\nexec sleep 180\n',{mode:0o700});
  const store=new LocalLyricsStore(path.join(profile,'local-lyrics'));
  for(const title of ['Alpha','Beta']){
    const lrc=path.join(profile,title+'.lrc');
    fs.writeFileSync(lrc,[0,1,2].map((i)=>['[00:00.00]','[00:12.00]','[01:00.00]'][i]+sentence(title,i)).join('\n'));
    store.importFile({...track(title),songKey:makeSongKey(track(title))},lrc);
  }
  // This run needs neither a real app/account nor the user's KuGou.ini.
  const app=await _electron.launch({
    executablePath:exe,
    args:[root,'--python='+mockPath,'--ini='+path.join(profile,'no-player.ini'),
      '--profile='+profile,'--layout=edge','--size=920x560',
      '--screenshot='+path.join(profile,'unused.png'),'--screenshot-delay=120000',
      ...(process.env.ELECTRON_HEADLESS ? ['--ozone-platform=headless','--disable-gpu'] : [])],
    env:{...process.env, APPDATA:profile}, timeout:30000,
  });
  try {
    const page=await app.firstWindow();
    const errors=[]; page.on('pageerror',err=>errors.push(err.message));
    await page.waitForLoadState('domcontentloaded');
    const pid=await app.evaluate(()=>process.pid);
    const cache=path.join(profile,'cache');
    const statePath=path.join(cache,'bridge-state-'+pid+'.json');
    const uiPath=path.join(cache,'ui-state-'+pid+'.json');
    assert.ok(fs.existsSync(cache),'live PlayerService creates its IPC directory');
    let seq=0;
    function atomicallyWrite(dest,data){
      const tmp=dest+'.tmp';
      fs.writeFileSync(tmp,JSON.stringify(data));
      fs.renameSync(tmp,dest);
    }
    function bridge(title,pos,status='paused',update=Date.now(),duration=180000,cover=false){
      const payload={...track(title),type:'state',sourceAppId:'KGMusic.exe',status,
         positionMs:pos,durationMs:duration,timelineUpdatedAt:update,bridgeSequence:++seq};
      if(cover){
        payload.coverBase64=fs.readFileSync(path.join(root,'assets/demo/cover.jpg'),'base64');
        payload.coverHash='synthetic-cover';
        payload.coverMime='image/jpeg';
      }
      atomicallyWrite(statePath,payload);
    }
    function ocr(positionMs){
      const captured=Date.now()-75; // simulate elapsed capture-to-recognition time
      atomicallyWrite(uiPath,{ok:true,positionMs,durationMs:180000,
        observedAt:captured,captureStartAt:captured-10,captureEndAt:captured+10,source:'test-window-ocr'});
    }
    async function shows(title,part) {
      await page.waitForFunction(s=>Array.from(document.querySelectorAll('#lyricsLayer .txt.base'),n=>n.textContent).join('').replace(/\s+/g,'')===s,
        squash(sentence(title,part)),{timeout:5500,polling:50});
    }
    async function instant() {
      assert.ok(await page.locator('.token').count());
      assert.equal(await page.locator('.token:not(.is-instant)').count(),0,'real seek should skip the entrance animation');
    }
    async function suspend() {
      const mode = await app.evaluate(async ({BrowserWindow})=>{
        const win=BrowserWindow.getAllWindows()[0];
        win.minimize();
        await new Promise(resolve=>setTimeout(resolve,80));
        if(win.isMinimized()) return 'minimize';
        win.hide();
        if(!win.isVisible()) return 'hide';
        throw new Error('headless compositor did not minimize or hide the real BrowserWindow');
      });
      assert.match(mode,/^(minimize|hide)$/);
      return mode;
    }
    async function restore(mode) {
      const visible = await app.evaluate(({BrowserWindow},mode)=>{
        const win=BrowserWindow.getAllWindows()[0];
        if(mode==='minimize') win.restore();
        if(!win.isVisible()) win.show();
        win.focus();
        return win.isVisible() && !win.isMinimized();
      },mode);
      assert.equal(visible,true);
    }
    async function holdBootSnapshot() {
      await app.evaluate(()=>{
        globalThis.__holdFixtureSnapshot=true;
        globalThis.__releaseFixtureSnapshot=null;
      });
      await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
      for(let i=0;i<80;i++){
        if(await app.evaluate(()=>typeof globalThis.__releaseFixtureSnapshot==='function')) return;
        await new Promise(resolve=>setTimeout(resolve,20));
      }
      assert.fail('no delayed snapshot requested');
    }
    await app.evaluate(({ipcMain}, root)=>{
      // Control the async response for the third song without any network.
      // A and B still pass through the real local lyric store.
      const api=process.getBuiltinModule('module').createRequire(root+'/main.js')('./backend/lyrics.js');
      api.searchKugouSong=async()=>({best:null});
      api.fetchLyrics=()=>new Promise(resolve=>{globalThis.__releaseFixtureLyrics=resolve;});
      // Delay only the reply, after the genuine main process sampled its state.
      // Private Electron getter is restricted to this optional test harness.
      const name='app:get-state';
      const read=ipcMain._invokeHandlers.get(name);
      ipcMain.removeHandler(name);
      ipcMain.handle(name,async(...args)=>{
        const snapshot=await read(...args);
        if(!globalThis.__holdFixtureSnapshot) return snapshot;
        globalThis.__holdFixtureSnapshot=false;
        return new Promise(resolve=>{globalThis.__releaseFixtureSnapshot=()=>resolve(snapshot);});
      });
    },root);
    bridge('Alpha',2200,'paused',Date.now(),180000,true);
    await shows('Alpha',0);
    await holdBootSnapshot();
    bridge('Alpha',62200);
    await shows('Alpha',2); await instant();
    if(process.env.SCREENSHOT_DIR) await page.screenshot({path:path.join(process.env.SCREENSHOT_DIR,'seek-forward-paused.png')});
    await app.evaluate(({BrowserWindow})=>{
      BrowserWindow.getAllWindows()[0].webContents.send('player:state',{songKey:'alpha|adaexample|nightferry',
        trackRevision:1,positionRevision:1,status:'paused',positionMs:2200});
      globalThis.__releaseFixtureSnapshot();
    });
    await page.waitForTimeout(400);
    await shows('Alpha',2);
    bridge('Alpha',2200);
    await shows('Alpha',0); await instant();
    bridge('Alpha',14000,'playing');
    await shows('Alpha',1); await instant();
    bridge('Alpha',2200,'playing');
    await shows('Alpha',0); await instant();
    const minimizeMode=await suspend();
    bridge('Alpha',62500,'playing'); // seek while floating window is truly suspended
    await shows('Alpha',2);
    await restore(minimizeMode);
    await shows('Alpha',2);
    if(process.env.SCREENSHOT_DIR) await page.screenshot({path:path.join(process.env.SCREENSHOT_DIR,'restored-after-hidden-seek.png')});
    await holdBootSnapshot();
    // Native hide reproduces the other resume path (e.g. hiding into tray).
    assert.equal(await app.evaluate(({BrowserWindow})=>{
      const win=BrowserWindow.getAllWindows()[0]; win.hide(); return win.isVisible();
    }),false);

    const old=Date.now()-2000;
    bridge('Beta',62000,'playing',old,180000);
    await shows('Beta',0); // old timeline cannot position a new song at 1:02
    bridge('Charlie',0,'paused',null,0);
    await page.waitForFunction(()=>Array.from(document.querySelectorAll('#lyricsLayer .txt.base'),n=>n.textContent).join('')==='正在寻找歌词');
    if(process.env.SCREENSHOT_DIR) await page.screenshot({path:path.join(process.env.SCREENSHOT_DIR,'new-track-loading.png')});

    await app.evaluate(({BrowserWindow})=>{
      const win=BrowserWindow.getAllWindows()[0];
      win.webContents.send('lyrics:state',{songKey:'alpha|adaexample|nightferry',
        trackRevision:1,status:'ready',lines:[{text:'ALPHA MUST NOT REAPPEAR',start:0,end:250000}]});
      win.webContents.send('player:state',{songKey:'beta|adaexample|nightferry',
        trackRevision:2,status:'paused',positionMs:60000});
      globalThis.__releaseFixtureSnapshot();
    });
    await page.waitForTimeout(400);
    assert.equal(squash((await page.locator('#lyricsLayer .txt.base').allTextContents()).join('')),'正在寻找歌词');
    await app.evaluate((_,lines)=>globalThis.__releaseFixtureLyrics({format:'lrc',source:'synthetic',lines}),
      [0,12000,60000].map((start,i)=>({start,end:[12000,60000,180000][i],text:sentence('Charlie',i)})));
    await shows('Charlie',0);
    await restore('hide');
    await shows('Charlie',0);
    t.diagnostic('Native BrowserWindow tested: '+minimizeMode+'→restore for seek, hide→show for A→B→C.');

    // Wait for the real track-settle window; then confirm a backwards or
    // forwards change only from two actual IPC file reads, not one.
    await page.waitForTimeout(3050);
    ocr(14000);
    await page.waitForTimeout(650);
    await shows('Charlie',0);
    ocr(14000);
    await shows('Charlie',1); await instant();
    ocr(60000); await page.waitForTimeout(650);
    await shows('Charlie',1);
    ocr(60000); await shows('Charlie',2); await instant();
    ocr(1000); await page.waitForTimeout(650);
    ocr(1000); await shows('Charlie',0); await instant();

    // Windows knows the old position but never publishes the new one.
    // The window's whole-second readings can prove a seek before the initial
    // SMTC anchor has expired, and an older published sample can't undo it.
    const oldAnchor=Date.now();
    bridge('Charlie',2100,'playing',oldAnchor);
    await shows('Charlie',0);
    await page.waitForFunction(()=>document.body.classList.contains('is-playing'));
    await page.waitForTimeout(180); // the first simulated capture must be after the anchor
    const seekAt=Date.now();
    for(let i=0;i<5;i++){
      ocr(Math.floor((62000+Date.now()-seekAt-75)/1000)*1000);
      await page.waitForTimeout(800);
      const text=squash((await page.locator('#lyricsLayer .txt.base').allTextContents()).join(''));
      if(text===squash(sentence('Charlie',2))) break;
    }
    await shows('Charlie',2); await instant();
    assert.ok(Date.now()-oldAnchor<6000,'OCR seek should land before the stale-window timeout');
    bridge('Charlie',3300,'playing',oldAnchor+100);
    await page.waitForTimeout(400);
    await shows('Charlie',2);
    bridge('Charlie',11950,'paused');
    await shows('Charlie',0);
    await page.waitForTimeout(180);
    ocr(12000);
    await page.waitForTimeout(800); await shows('Charlie',0);
    ocr(12000);
    await page.waitForTimeout(800); await shows('Charlie',0);
    ocr(12000);
    await shows('Charlie',1); await instant();
    assert.deepEqual(errors,[]);
  } finally {
    await app.close();
  }
});
