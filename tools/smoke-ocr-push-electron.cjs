'use strict';

// Real Electron and actual child stdout/Python sender. Captured timestamps and
// playback are synthetic; this isolates transport latency, not Windows OCR.
const {_electron}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const assert=require('node:assert/strict');
const {test}=require('node:test');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {LocalLyricsStore}=require('../backend/local-lyrics');
const {makeSongKey}=require('../backend/player');
const root=path.resolve(__dirname,'..');
const track={title:'Night Ferry',artist:'Offline Fixture',album:'Fixture'};
const cues=['The boat waits at a calm harbour','Red lantern crosses the last channel','Beyond the black lighthouse'];
const squish=text=>text.replace(/\s+/gu,'');
const write=(dest,obj)=>{
  fs.writeFileSync(dest+'.tmp',JSON.stringify(obj));
  fs.renameSync(dest+'.tmp',dest);
};
const summary=data=>{
  const a=[...data].sort((x,y)=>x-y);
  assert.ok(a.length>0 && a[0]>=0);
  return {n:a.length,p50ms:a[Math.ceil(a.length*.5)-1],p95ms:a[Math.ceil(a.length*.95)-1],worstMs:a.at(-1)};
};
async function once(route, job) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fici-pipe-native-')),mock=path.join(dir,'real-child-fixture');
  let app;
  try {
    fs.writeFileSync(mock,'#!/bin/sh\nshift; shift\nexec python3 -B "$FICI_PIPE_QA" "$@"\n',{mode:0o700});
    const lrc=path.join(dir,'test.lrc');
    fs.writeFileSync(lrc,cues.map((s,i)=>['[00:00.00]','[00:50.00]','[01:40.00]'][i]+s).join('\n'));
    new LocalLyricsStore(path.join(dir,'local-lyrics')).importFile({...track,songKey:makeSongKey(track)},lrc);
    app=await _electron.launch({
      executablePath:process.env.ELECTRON_PATH||require('electron'),
      args:[root,'--profile='+dir,'--python='+mock,'--ini='+path.join(dir,'no.ini'),
        '--screenshot='+path.join(dir,'not-created.png'),'--screenshot-delay=160000',
        ...(process.env.ELECTRON_HEADLESS?['--ozone-platform=headless','--disable-gpu']:[])],
      env:{...process.env,APPDATA:dir,FICI_QA_TRANSPORT:route,
        FICI_PIPE_QA:path.join(root,'tools','qa-clock-pipe-fixture.py')}, timeout:15000,
    });
    const page=await app.firstWindow();
    const errors=[];
    page.on('pageerror',err=>errors.push(err.message));
    await page.waitForLoadState('domcontentloaded');
    const shows=async i=>page.waitForFunction(want=>Array.from(document.querySelectorAll('#lyricsLayer .txt.base'),n=>n.textContent)
      .join('').replace(/\s+/gu,'')===want,squish(cues[i]),{timeout:5000,polling:20});
    await shows(0);
    await page.evaluate(()=>{
      const seen=window._ocrPushSeen=[];
      let prev=-1;
      window.lyricWindow.onPlayer(e=>{
        if(e.positionRevision!==prev && e.songKey){
          prev=e.positionRevision;
          const display=Array.from(document.querySelectorAll('#lyricsLayer .txt.base'),x=>x.textContent)
            .join('').replace(/\s+/gu,'');
          seen.push({time:Date.now(),position:e.positionMs,provisional:e.clockProvisional,display,rev:prev});
        }
      });
    });
    write(path.join(dir,'pipe-start.json'),{count:20});
    const report=await job({app,page,dir,shows});
    assert.deepEqual(errors,[]);
    return report;
  } finally {
    if(app) await app.close();
    fs.rmSync(dir,{force:true,recursive:true});
  }
}
async function waitFile(file,intv=15,timeout=9000){
  const until=Date.now()+timeout;
  while(Date.now()<until){
    try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch{}
    await new Promise(resolve=>setTimeout(resolve,intv));
  }
  throw new Error('fixture file not published: '+path.basename(file));
}
function readRows(f){return waitFile(path.join(f.dir,'pipe-results.json'));}
function events(page){return page.evaluate(()=>window._ocrPushSeen);}

test('actual Python push vs file polling from first trustworthy publication to new lyric DOM', {
  skip:process.platform==='win32'?'Linux synthetic acceptance, not real Windows':false,timeout:34000,
},async t=>{
  const results=[];
  for(const kind of ['file','push']){
    results.push(await once(kind,async f=>{
      const raw=await readRows(f);
      const vis=await events(f.page);
      const relevant=vis.filter(v=>v.provisional);
      assert.equal(relevant.length,raw.length,'duplicates must not create extra position revisions');
      const joined=relevant.map((item,i)=>{
        const row=raw[i];
        assert.equal(item.position,row.target);
        assert.equal(item.display,squish(cues[i%2===0?1:0]));
        if(kind==='push') assert.ok(row.wireAt>0);
        return {...row,visibleAt:item.time,delay:item.time-(kind==='push'?row.wireAt:row.fileAt)};
      });
      const ahead=joined.filter(row=>row.visibleAt<row.verifyAvailableAt).length;
      assert.ok(ahead>=18,'most provisional lines must be visible before generic check output');
      if(kind==='push') assert.equal(joined[3].fileAt,null,'one real provisional click has no fast file at all');
      return {transport:kind,actualChild:true,demonstratedBeforeVerify:ahead,
        metrics:summary(joined.map(x=>x.delay)),raw:joined};
    }));
  }
  const report={fixture:'real Linux Electron and Python child; synthetic captured positions; DOM observed on player IPC',
    results};
  if(process.env.OCR_PUSH_REPORT) fs.writeFileSync(process.env.OCR_PUSH_REPORT,JSON.stringify(report,null,2)+'\n');
  t.diagnostic(JSON.stringify(results.map(({raw,...r})=>r)));
});

test('native restart and pipe closure fall safely back to files; no truncated or stale run can move lyrics', {
  skip:process.platform==='win32'?'Linux shell fixture':false,timeout:17000,
},async t=>{
  await once('fault',async f=>{
    const broken=await waitFile(path.join(f.dir,'pipe-break-state.json'));
    await waitFile(path.join(f.dir,'pipe-reconnected.json'));
    await f.shows(2);
    const seen=await events(f.page);
    const targets=seen.filter(p=>p.provisional);
    assert.deepEqual(targets.map(p=>p.position),[61500,1500,109500]);
    assert.ok(targets[0].time>=broken.completedAt,'first half alone must never update');
    assert.ok(targets[1].time>=broken.completedAt && targets[1].time<targets[2].time);
    t.diagnostic('A complete continuation was required; after pipe close a real file-only change and a new child handshake each updated the actual DOM.');
  });
});
