'use strict';
// Render the real local HTML, CSS and bootstrap. The KuGou/IPC input and
// media clock are synthetic; Chromium really calculates CSS and draws text.
const {chromium, _electron} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const {pathToFileURL} = require('node:url');

test('opening stays intact; later lines start moving immediately, with cue-accurate colour', {timeout:45000}, async t => {
  let page;
  if(process.env.ELECTRON_PATH) {
    const profile=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'fici-motion-fixture-'));
    const app=await _electron.launch({executablePath:process.env.ELECTRON_PATH,
      args:[path.join(__dirname,'fixtures','lyric-entry-window.cjs'),'--profile='+profile,
        ...(process.env.ELECTRON_HEADLESS ? ['--ozone-platform=headless','--disable-gpu'] : [])]});
    t.after(async()=>{try {await app.close();} finally {fs.rmSync(profile,{recursive:true,force:true});}});
    page=await app.firstWindow();
  } else {
    const browser = await chromium.launch({
      headless:true, ...(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {}),
    });
    t.after(()=>browser.close());
    page = await browser.newPage({viewport:{width:820,height:480},reducedMotion:'no-preference'});
  }
  const errors=[]; page.on('pageerror', e=>errors.push(e.message));
  await page.addInitScript(()=>{
    let now=0, queue=[];
    Object.defineProperty(performance,'now',{value:()=>now});
    window.requestAnimationFrame = cb => {queue.push(cb); return queue.length;};
    let player, lyrics;
    window.lyricWindow={onPlayer:cb=>{player=cb;},onLyrics:cb=>{lyrics=cb;}};
    window.fixture={
      player(s){player(s);}, lyrics(s){lyrics(s);},
      tick(ms){now=ms; const batch=queue;queue=[]; for(const cb of batch) cb(ms);}
    };
  });
  await page.goto(pathToFileURL(path.resolve(__dirname,'../src/index.html')).href);
  await page.evaluate(()=>document.fonts.ready);
  const seq=[
    {text:'Opening',start:1000,end:1400,words:[{text:'Opening',start:1000,end:1400}]},
    {text:'Tap snap',start:1400,end:1520,words:[
      {text:'Tap',start:1400,end:1460},{text:' snap',start:1460,end:1520}]},
    {text:'Turn',start:1520,end:1600,words:[{text:'Turn',start:1520,end:1600}]},
    {text:'Quiet now',start:1700,end:3000,words:[
      {text:'Quiet',start:1700,end:2100},{text:' now',start:2100,end:3000}]},
  ];
  const state=(songKey,trackRevision,positionMs,status='playing',positionRevision=1)=>({
    status,songKey,trackRevision,positionRevision,positionMs,durationMs:11000,title:songKey
  });
  const emit=(method,data)=>page.evaluate(([key,v])=>window.fixture[key](v),[method,data]);
  const tick=ms=>emit('tick',ms);
  const ready=(key,r,lines)=>emit('lyrics',{songKey:key,trackRevision:r,status:'ready',source:'fixture',lines});
  async function props(){
    return page.locator('#lyricsLayer .token').evaluateAll(nodes=>nodes.map(el=>{
      const css=getComputedStyle(el), txt=el.querySelector('.token-text');
      const fill=el.querySelector('.fill'), cs=getComputedStyle(fill);
      const entry=el.getAnimations().find(a=>a.animationName?.startsWith('token-in'));
      const opacityCurve=entry?.effect.getKeyframes().map(x=>[x.computedOffset,Number(x.opacity)]);
      return {opacityCurve,text:el.querySelector('.base').textContent, later:el.classList.contains('is-following-line'),
        active:el.classList.contains('is-active'),instant:el.classList.contains('is-instant'),
        startScale:parseFloat(css.getPropertyValue('--entry-scale'))||0.78,
        delay:css.animationDelay,duration:parseFloat(css.animationDuration)*1000, animation:css.animationName,
        fill:cs.opacity, fillTime:cs.transitionDuration, clip:parseFloat(txt.style.getPropertyValue('--p'))||0,
        float:getComputedStyle(el.querySelector('.token-float')).animationName,
        scaleTime:parseFloat(getComputedStyle(txt).transitionDuration.split(',')[0])*1000};
    }));
  }
  async function shot(name){
    if(!process.env.SCREENSHOT_DIR)return;
    fs.mkdirSync(process.env.SCREENSHOT_DIR,{recursive:true});
    await page.screenshot({path:path.join(process.env.SCREENSHOT_DIR,'lyrics-'+name+'.png')});
  }
  await emit('player',state('A',1,0));
  await ready('A',1,seq);
  let tokens=await props(); assert.equal(tokens.length,1);
  assert.equal(tokens[0].later,false);
  assert.equal(tokens[0].animation,'token-in'); assert.ok(parseFloat(tokens[0].delay)>0);
  assert.deepEqual(tokens[0].opacityCurve,[[0,.55],[.14,1],[1,1]],'song opener keeps its existing entrance');
  assert.ok(tokens[0].duration>=580&&tokens[0].duration<=740);
  assert.equal(await page.locator('#lyricsLayer').evaluate(el=>el.classList.contains('is-waiting')),true);
  await shot('first-line');
  await tick(1399); tokens=await props();
  assert.equal(tokens[0].text,'Opening'); assert.equal(tokens[0].active,true);
  // Previous line is still visible on its last beat, even for very close cues.
  await tick(1400); tokens=await props();
  assert.deepEqual(tokens.map(x=>x.text),['Tap','snap']);
  assert.ok(tokens.every(x=>x.later && !x.instant && x.delay==='0s' && x.animation==='token-in-soft' && x.duration===30));
  assert.ok(tokens.every(x=>x.startScale>0.95&&x.startScale<1),'rapid notes keep just a little of the float');
  assert.deepEqual(tokens.map(x=>x.active),[true,false]);
  assert.deepEqual(tokens.map(x=>x.fill),['1','0']);
  assert.deepEqual(tokens[0].opacityCurve,[[0,1],[.34,1],[1,1]],'sung token never fades in late');
  assert.deepEqual(tokens[1].opacityCurve,[[0,0],[.34,1],[1,1]],'upcoming token uses the old reveal curve without dwell');
  assert.ok(tokens.every(x=>x.fillTime==='0s' && x.float==='token-bob'));
  await tick(1430);tokens=await props();
  assert.ok(tokens[0].clip>=45&&tokens[0].clip<=55);
  await shot('quick-words');
  await tick(1460);tokens=await props();
  assert.deepEqual(tokens.map(x=>x.active),[false,true]);assert.deepEqual(tokens.map(x=>x.fill),['0','1']);
  assert.ok(tokens[1].scaleTime>=0&&tokens[1].scaleTime<=12.1);
  await tick(1519);assert.equal((await props())[1].active,true);
  await tick(1520);tokens=await props();
  assert.equal(tokens[0].text,'Turn');assert.equal(tokens[0].active,true);
  assert.ok(tokens[0].duration>=26&&tokens[0].duration<=27);
  await tick(1599);assert.equal((await props())[0].text,'Turn');
  // Following a completed cue, an actual gap can still preview the next line.
  await tick(1600);tokens=await props();
  assert.equal(tokens[0].text,'Quiet'); assert.ok(tokens.every(x=>!x.active&&x.delay==='0s'&&x.duration===180));
  assert.ok(tokens.every(x=>x.animation==='token-in-soft'));
  await tick(1700);assert.equal((await props())[0].active,true);
  await tick(1840);await shot('normal-word');
  // Paused forward/backward seeks are immediately accurate; no re-entry flash.
  await emit('player',state('A',1,1470,'paused',2));tokens=await props();
  assert.deepEqual(tokens.map(x=>x.active),[false,true]);assert.ok(tokens.every(x=>x.instant&&x.animation==='none'));
  await emit('player',state('A',1,1120,'paused',3));tokens=await props();
  assert.equal(tokens[0].later,false);assert.equal(tokens[0].active,true);assert.equal(tokens[0].instant,true);
  // Seeking again to a later line, then changing songs, must not inherit A's state.
  await emit('player',state('A',1,2500,'paused',4));
  await emit('player',state('B',2,0,'playing',1));await ready('B',2,seq);
  tokens=await props();assert.equal(tokens[0].later,false);assert.ok(parseFloat(tokens[0].delay)>0);
  // If data arrives after a mid-song seek, display the right cue immediately.
  await emit('player',state('C',3,1470,'paused'));await ready('C',3,seq);
  tokens=await props();assert.ok(tokens.every(x=>x.instant));assert.equal(tokens[1].active,true);
  // LRC without word timings still projects a word sweep; no timing fabricated for missing lyrics.
  await emit('player',state('D',4,0,'paused'));
  await ready('D',4,[{start:0,end:1300,text:'First'},{start:1300,end:3500,text:'Snow falls'}]);
  await emit('player',state('D',4,1550,'paused',2));tokens=await props();
  assert.equal(tokens[0].text,'Snow');assert.equal(tokens[0].active,true);assert.ok(tokens[0].clip>0);
  await emit('lyrics',{songKey:'D',trackRevision:4,status:'none'});
  assert.ok((await props()).map(x=>x.text).join('').includes('没有同步歌词'));
  assert.deepEqual(errors,[]);
  t.diagnostic('Observed 30 ms entry for two 60 ms KRC words, 27 ms for the next 80 ms line, 180 ms in a real rest; zero later-line hold. First-line 55% / 14% and later 0% / 34% opacity keyframes checked; active tokens are immediately opaque. Synthetic media clock, real Chromium CSS.');
});
