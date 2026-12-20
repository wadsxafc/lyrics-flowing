'use strict';
const {_electron}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const {test}=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const root=path.resolve(__dirname,'..');
test('minimize keeps the player, X exits the process and saves state; no tray resurrection', {timeout:38000},async t=>{
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'fici-menu-native-'));
 t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));const headless=!!process.env.ELECTRON_HEADLESS;
 const app=await _electron.launch({executablePath:process.env.ELECTRON_PATH||require('electron'),
  args:[headless?path.join(root,'tools/fixtures/native-cover-demo.cjs'):root,'--demo','--demo-state=paused','--profile='+tmp,
   ...(headless?['--ozone-platform=headless','--disable-gpu']:[])]});
 const proc=app.process();
 try {
  const page=await app.firstWindow();await page.waitForSelector('#lyricsLayer .txt.base');
  const status=await app.evaluate(async({BrowserWindow})=>{
    const w=BrowserWindow.getAllWindows()[0];w.minimize();await new Promise(r=>setTimeout(r,150));
    const actuallyMinimized=w.isMinimized();const exists=!w.isDestroyed()&&BrowserWindow.getAllWindows().length===1;
    w.restore();return {actuallyMinimized,exists};
  });
  assert.ok(status.exists);if(process.platform==='win32')assert.ok(status.actuallyMinimized,'native taskbar minimization not observed');
  t.diagnostic('verified compositor minimization = '+status.actuallyMinimized+'; platform='+process.platform);
  const closed=app.waitForEvent('close',{timeout:7500});
  // Native X/Alt+F4 follow the same cancellable close event (not a forced win.destroy()).
  await app.evaluate(({BrowserWindow})=>{setImmediate(()=>BrowserWindow.getAllWindows()[0].close());});
  await closed;
  assert.ok(proc.exitCode===0||proc.exitCode===null); // close event observes the process shutdown; below waits for its actual exit.
  if(proc.exitCode===null&&proc.signalCode===null)await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('process survived X')),3500);proc.once('exit',()=>{clearTimeout(timer);resolve();});});
  assert.equal(proc.exitCode,0);assert.ok(fs.existsSync(path.join(tmp,'window-state.json')));
 } finally {if(proc.exitCode===null&&proc.signalCode===null)await app.close().catch(()=>{});}
});
