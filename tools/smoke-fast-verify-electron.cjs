'use strict';

// Real Electron main, IPC and DOM. Windows capture and WinRT are replaced
// with generated pixels and actual Linux Tesseract. No live player or network.
const {_electron}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {test}=require('node:test');
const {LocalLyricsStore}=require('../backend/local-lyrics');
const {makeSongKey}=require('../backend/player');
const root=path.resolve(__dirname,'..');
const split=!!process.env.FICI_SPLIT_WORKER;
const scenario=process.env.FICI_SPLIT_SCENARIO||'stable';
const script=path.join(root,split?'tools/qa-split-ocr-wire.py':'tools/qa-fast-verify-ocr.py');
const track={title:'Night Ferry',artist:'Offline Fixture',album:'Fixture'};
const words=['The boat waits at a calm harbour','Red lantern crosses the last channel','Beyond the black lighthouse'];
const squish=x=>x.replace(/\s+/gu,'');
const write=(dest,obj)=>{
  fs.writeFileSync(dest+'.tmp',JSON.stringify(obj));
  fs.renameSync(dest+'.tmp',dest);
};
function ocr(args) {
  const proc=spawn(process.env.FICI_QA_PYTHON || 'python3',['-B',script,...args],{stdio:['ignore','pipe','pipe']});
  let out='',error='';
  proc.stdout.on('data',b=>{out+=b});
  proc.stderr.on('data',b=>{error+=b});
  return new Promise((resolve,reject)=>{
    proc.once('error',reject);
    proc.once('close',code=>{
      if(code!==0) reject(new Error('Synthetic OCR worker: '+error));
      else {try{resolve(JSON.parse(out))}catch(e){reject(e)}}
    });
  });
}

test('real UI: genuine OCR protocol can show a provisional line first; same-tick coalescing and generation order', {
  skip:process.platform==='win32'?'uses a Linux OCR fixture':false,timeout:40000
},async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fici-scan-fast-native-'));
  const bridge=path.join(dir,'fixture-media');
  const argsFile=path.join(dir,'bridge-args.txt');
  fs.writeFileSync(bridge,'#!/bin/sh\nprintf "%s\\n" "$@" > "$FICI_FIXTURE_ARGS"\nexec sleep 200\n',{mode:0o700});
  const lrc=path.join(dir,'trip.lrc');
  fs.writeFileSync(lrc,words.map((s,i)=>['[00:00.00]','[00:50.00]','[01:40.00]'][i]+s).join('\n'));
  new LocalLyricsStore(path.join(dir,'local-lyrics')).importFile({...track,songKey:makeSongKey(track)},lrc);
  let app;
  try {
    app=await _electron.launch({
      executablePath:process.env.ELECTRON_PATH||require('electron'),
      args:[root,'--profile='+dir,'--python='+bridge,'--ini='+path.join(dir,'nothing.ini'),
        '--screenshot='+path.join(dir,'not-needed.png'),'--screenshot-delay=180000',
        ...(process.env.ELECTRON_HEADLESS?['--ozone-platform=headless','--disable-gpu']:[])],
      env:{...process.env,APPDATA:dir,FICI_FIXTURE_ARGS:argsFile},
      timeout:20000,
    });
    const page=await app.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    const wait=async(text)=>page.waitForFunction(want=>Array.from(document.querySelectorAll('#lyricsLayer .txt.base'),x=>x.textContent)
      .join('').replace(/\s+/gu,'')===want,squish(text),{timeout:4000,polling:25});
    await page.evaluate(()=>{
      const history=window.__fastVerifyQa={events:[],frames:[],current:null};
      const text=()=>Array.from(document.querySelectorAll('#lyricsLayer .txt.base'),x=>x.textContent)
        .join('').replace(/\s+/gu,'');
      window.lyricWindow.onPlayer(p=>{
        const event={wall:Date.now(),position:p.positionMs,rev:p.positionRevision,
          provisional:p.clockProvisional,display:text()};
        const previous=history.current;
        history.current=event;
        if(!previous || previous.rev!==event.rev || previous.provisional!==event.provisional) {
          history.events.push(event);
          if(event.provisional) requestAnimationFrame(()=>requestAnimationFrame(()=>{
            if(history.current.provisional && history.current.rev===event.rev)
              history.frames.push({...event,frameAtWall:Date.now(),display:text()});
          }));
        }
      });
    });
    let config='';
    for(let i=0;i<90 && !config.includes('--ui-run');i++){
      try{config=fs.readFileSync(argsFile,'utf8')}catch{}
      if(!config.includes('--ui-run')) await page.waitForTimeout(30);
    }
    const parts=config.trim().split('\n');
    function arg(name){const i=parts.indexOf(name);assert.ok(i>=0);return parts[i+1]}
    const fastPath=arg('--ui-fast-file'),verifyPath=arg('--ui-verify-file'),run=arg('--ui-run');
    assert.equal(arg('--ui-interval'),'0.8','this candidate never changes cadence');
    write(arg('--state-file'),{...track,type:'state',sourceAppId:'KuGou-fixture',status:'paused',uiEpoch:11,
      bridgeSequence:1,positionMs:1500,durationMs:180000,timelineUpdatedAt:Date.now()-7200});
    await wait(words[0]);

    // Report the separate stage costs. This test deliberately delays verification
    // in the synthetic recognizer so it can demonstrate a visible provisional
    // frame under the new 25 ms file checks; it is not Windows latency.
    const delay=process.env.FICI_VERIFY_FIXTURE_DELAY ?? '.35';
    const runOne=ocr(['--wire','--run',run,'--fast-file',fastPath,'--verify-file',verifyPath,'--delay',delay,
      ...(split?['--state-file',arg('--state-file').replace('bridge-state-','ui-state-'),'--scenario',scenario]:[])]);
    const [phases]=await Promise.all([runOne,wait(words[1])]);
    if(split && scenario==='rapid'){
      await wait(words[0]);
      const captured=await page.evaluate(()=>window.__fastVerifyQa);
      assert.ok(captured.events.some(r=>r.position===61500 && r.provisional));
      assert.ok(captured.events.some(r=>r.position===11500 && r.provisional));
      assert.ok(phases.oldVerifyWasSuppressed && phases.captureDuringOldVerification>0);
      const proof={actualConcurrentPythonAndElectron:true,rapidBecameVisible:true,
        copiesDuringOldVerification:phases.captureDuringOldVerification,
        acceptedStates:captured.events,packets:phases.packets};
      if(process.env.FICI_FAST_REPORT) fs.writeFileSync(process.env.FICI_FAST_REPORT,JSON.stringify(proof,null,2)+'\n');
      t.diagnostic('Actual split workers kept new capture active during prior OCR; the native lyric DOM followed both known jumps.');
      return;
    }
    assert.equal(phases.packets.length,2);
    assert.equal(phases.packets[1].packet.verifiedClock,true);
    await page.waitForFunction(s=>window.__fastVerifyQa.frames.some(f=>f.display===s),squish(words[1]),
      {timeout:3000,polling:30});
    await page.waitForFunction(()=>window.__fastVerifyQa.events.some(x=>x.position===61500 && !x.provisional));
    const measured=await page.evaluate(()=>window.__fastVerifyQa);
    const event=measured.events.find(e=>e.position===61500 && e.provisional);
    const rendered=measured.frames.find(e=>e.position===61500 && e.provisional);
    assert.ok(event && rendered);
    assert.equal(rendered.display,squish(words[1]));
    const report={source:'real Linux Electron + actual Tesseract on synthetic pixels',artificialDelayMs:Number(delay)*1000,
      templateMs:phases.fastTemplateCoreWithDecodeMs,
      fastFileToLyricsCallbackMs:event.wall-phases.packets[0].wall,
      fastFileToObservedRafMs:rendered.frameAtWall-phases.packets[0].wall,
      captureToObservedRafMs:rendered.frameAtWall-phases.captureAtWall,
      firstRafBeforeVerifierFile:rendered.frameAtWall<phases.packets[1].wall,
      verifyEnteredAfterFastFileMs:phases.genericEnteredAfterFirstPublishMs,
      afterFastToVerifyFileMs:phases.verifyPublishedAfterFastMs,
      firstValidPosition:rendered.position};
    assert.ok(report.fastFileToLyricsCallbackMs>=0);
    assert.equal(report.firstRafBeforeVerifierFile,true);

    function frame(generation,positionMs){
      const at=Date.now()-20;
      const uiSurface=phases.packets[0].packet.uiSurface;
      return {ok:true,stage:'fast',uiRun:run,uiEpoch:11,generation:(split?1000:0)+generation,
        ...(uiSurface?{uiSurface}:{}),positionMs,durationMs:180000,
        observedAt:at,captureStartAt:at-4,captureEndAt:at+4,recognizer:'digits-roi'};
    }
    function check(p,positionMs){return {...p,stage:'verify',positionMs,recognizer:'windows-roi',verifiedClock:true};}
    function untilPos(position){return page.waitForFunction(pos=>window.__fastVerifyQa.current?.position===pos,
      position,{timeout:3000,polling:25});}

    const jointlyAvailable=frame(2,111000);
    await app.evaluate((_,files)=>{
      const fs=process.getBuiltinModule('node:fs');
      for(const [file,obj] of files){
        fs.writeFileSync(file+'.tmp',JSON.stringify(obj));fs.renameSync(file+'.tmp',file);
      }
    },[[fastPath,jointlyAvailable],[verifyPath,check(jointlyAvailable,68000)]]);
    await untilPos(68500);
    await wait(words[1]);
    const combined=await page.evaluate(()=>window.__fastVerifyQa.events);
    assert.ok(combined.some(e=>e.position===68500&&!e.provisional));
    assert.ok(!combined.some(e=>e.position===111500),'do not flash a value whose verdict was already available');
    report.coalescedLoserWasNotDisplayed=true;

    const falseDigit=frame(3,110000);
    write(fastPath,falseDigit);await wait(words[2]);
    await page.waitForFunction(()=>window.__fastVerifyQa.frames.some(f=>f.position===110500),
      null,{timeout:3000,polling:30});
    write(verifyPath,check(falseDigit,60000));
    await untilPos(60500);await wait(words[1]);
    report.injectedWrongDigitDisplayedThenCorrected={first:110500,after:60500};

    await page.waitForTimeout(45); // next synthetic capture really follows the previous anchor
    const before=frame(4,165000);
    write(fastPath,before);await untilPos(165500);
    await page.waitForTimeout(45);
    const after=frame(5,2000);
    // Supply a known stale previous reply in the same main-process turn.
    await app.evaluate((_,files)=>{
      const fs=process.getBuiltinModule('node:fs');
      for(const [file,obj] of files){
        fs.writeFileSync(file+'.tmp',JSON.stringify(obj));fs.renameSync(file+'.tmp',file);
      }
    },[[fastPath,after],[verifyPath,check(before,133000)]]);
    await untilPos(2500);await wait(words[0]);
    write(verifyPath,check(after,2000));await page.waitForTimeout(330);
    const final=await page.evaluate(()=>window.__fastVerifyQa);
    assert.equal(final.current.position,2500);
    assert.ok(!final.events.some(e=>e.position===133500));
    report.stalePreviousJumpDidNotShow=true;

    // A same-revision high-delay phase correction takes an earlier clock
    // sample just across a lyric boundary. The native renderer must not
    // show the old line, but a genuine later seek must still snap to it.
    const base=await page.evaluate(async()=>(await window.lyricWindow.getInitialState()).player);
    await app.evaluate(({BrowserWindow},p)=>BrowserWindow.getAllWindows()[0].webContents.send(
      'player:state',{...p,positionSampledAt:Date.now(),status:'playing',positionMs:100010,positionRevision:100}),base);
    await wait(words[2]);
    await page.evaluate(()=>{
      window.__phaseLineChanges=[];
      const area=document.querySelector('#lyricsLayer');
      new MutationObserver(()=>window.__phaseLineChanges.push(Array.from(area.querySelectorAll('.txt.base'),
        n=>n.textContent).join('').replace(/\s+/gu,''))).observe(area,{childList:true,subtree:true});
    });
    await app.evaluate(({BrowserWindow},p)=>BrowserWindow.getAllWindows()[0].webContents.send(
      'player:state',{...p,positionSampledAt:Date.now(),status:'playing',positionMs:99740,positionRevision:100,
        phaseAdjusting:true,phaseRate:.82}),base);
    await page.waitForTimeout(240);
    await wait(words[2]);
    assert.ok(!(await page.evaluate(()=>window.__phaseLineChanges)).includes(squish(words[1])));
    await app.evaluate(({BrowserWindow},p)=>BrowserWindow.getAllWindows()[0].webContents.send(
      'player:state',{...p,positionSampledAt:Date.now(),status:'playing',positionMs:64000,positionRevision:101,
        phaseAdjusting:false,phaseRate:1}),base);
    await wait(words[1]);
    report.nativePhaseDidNotRewindAndRealSeekDid=true;

    report.electron=await app.evaluate(()=>process.versions.electron);
    report.events=final.events;
    if(process.env.FICI_FAST_REPORT) fs.writeFileSync(process.env.FICI_FAST_REPORT,JSON.stringify(report,null,2)+'\n');
    if(process.env.FICI_FAST_SCREENSHOT) await page.screenshot({path:process.env.FICI_FAST_SCREENSHOT});
    t.diagnostic(JSON.stringify({...report,events:undefined}));
  } finally {
    if(app) await app.close();
    fs.rmSync(dir,{recursive:true,force:true});
  }
});
