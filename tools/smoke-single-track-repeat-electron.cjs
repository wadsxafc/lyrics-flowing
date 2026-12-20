'use strict';
const { _electron }=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {LocalLyricsStore}=require('../backend/local-lyrics');
const {makeSongKey}=require('../backend/player');

test('Electron loop: tail→same start replays authored opening, ordinary seek remains instant',{timeout:45000},async t=>{
  const profile=fs.mkdtempSync(path.join(os.tmpdir(),'floating-loop-'));
  t.after(()=>fs.rmSync(profile,{recursive:true,force:true}));
  const bridge=path.join(profile,'mock-source');
  fs.writeFileSync(bridge,'#!/bin/sh\nexec sleep 120\n',{mode:0o700});
  const fixture=path.join(profile,'fixture.lrc');
  fs.writeFileSync(fixture,'[00:00.00]Opening lantern\n[00:18.00]Middle trail\n[00:58.00]Ending harbour\n');
  const track={title:'Loop fixture',artist:'Ada Example',album:'Synthetic'};
  new LocalLyricsStore(path.join(profile,'local-lyrics')).importFile({...track,songKey:makeSongKey(track)},fixture);
  const app=await _electron.launch({executablePath:process.env.ELECTRON_PATH,args:[path.resolve(__dirname,'..'),
    '--python='+bridge,'--ini='+path.join(profile,'no-player.ini'),'--profile='+profile,
    '--layout=edge','--size=920x560','--screenshot='+path.join(profile,'unused.png'),'--screenshot-delay=120000',
    '--ozone-platform=headless','--disable-gpu'],env:{...process.env,APPDATA:profile},timeout:25000});
  try {
    const page=await app.firstWindow(); await page.waitForLoadState('domcontentloaded');
    const errors=[];page.on('pageerror',e=>errors.push(e.message));
    const pid=await app.evaluate(()=>process.pid);
    const cache=path.join(profile,'cache');
    const bridgePath=path.join(cache,'bridge-state-'+pid+'.json');
    const ocrPath=path.join(cache,'ui-state-'+pid+'.json');
    let seq=0;
    function put(p,data){const pending=p+'.part';fs.writeFileSync(pending,JSON.stringify(data));fs.renameSync(pending,p);}
    function smtc(positionMs,stamp=Date.now()){put(bridgePath,{...track,type:'state',sourceAppId:'KGMusic.exe',
      positionMs,status:'playing',durationMs:60000,bridgeSequence:++seq,timelineUpdatedAt:stamp});}
    function ocr(positionMs){const at=Date.now()-18;put(ocrPath,{ok:true,positionMs,durationMs:60000,
      observedAt:at,captureStartAt:at-8,captureEndAt:at+8,captureMethod:'fictional fixture'});}
    const shows=s=>page.waitForFunction(s=>Array.from(document.querySelectorAll('#lyricsLayer .txt.base'),x=>x.textContent)
      .join('').replace(/\s+/g,'')===s,s,{timeout:6500,polling:40});
    smtc(60000);await shows('Endingharbour');
    if (process.env.LF_LOOP_SHOTS) await page.screenshot({path:path.join(process.env.LF_LOOP_SHOTS,'单曲循环-末句.png')});
    ocr(0); await new Promise(r=>setTimeout(r,420)); smtc(60000);
    await new Promise(r=>setTimeout(r,180));ocr(0);
    await shows('Openinglantern');
    assert.ok(await page.locator('.token').count());
    assert.equal(await page.locator('.token.is-instant').count(),0,'confirmed loop plays authored opening');
    assert.ok(await page.locator('.token').first().evaluate(el=>parseFloat(el.style.getPropertyValue('--in-delay'))>0));
    if (process.env.LF_LOOP_SHOTS) await page.screenshot({path:path.join(process.env.LF_LOOP_SHOTS,'单曲循环-首句.png')});
    await new Promise(r=>setTimeout(r,180));smtc(18000);await shows('Middletrail');
    assert.equal(await page.locator('.token:not(.is-instant)').count(),0,'manual seek remains instant');
    assert.deepEqual(errors,[]);
  } finally {await app.close();}
});
