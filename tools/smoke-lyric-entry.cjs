'use strict';
// Render the real local HTML, CSS and bootstrap. The KuGou/IPC input and
// media clock are synthetic; Chromium really calculates CSS and draws text.
const {chromium, _electron} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const {pathToFileURL} = require('node:url');

test('the authored landing and true karaoke time remain independent, including 60 ms notes', {timeout:45000}, async t => {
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
    {text:'Quiet now',start:1700,end:3700,words:[
      {text:'Quiet',start:1700,end:2350},{text:' now',start:2350,end:3700}]},
    {text:'Rainbow',start:4000,end:5500,words:[{text:'Rainbow',start:4000,end:5500}]},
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
      const plainEl=el.querySelector('.token-plain'), plain=getComputedStyle(plainEl);
      const base=el.querySelector('.base'), shade=getComputedStyle(base), textStyle=getComputedStyle(txt);
      const float=getComputedStyle(el.querySelector('.token-float'));
      const entry=el.getAnimations().find(a=>a.animationName?.startsWith('token-'));
      const reveal=plainEl.getAnimations().find(a=>a.animationName==='token-reveal');
      const fade=fill.getAnimations().find(a=>a.transitionProperty==='opacity');
      const emphasis=txt.getAnimations().find(a=>a.transitionProperty==='transform');
      const opacityCurve=anim=>anim?.effect.getKeyframes().filter(k=>k.opacity!==undefined).map(k=>[k.computedOffset,Number(k.opacity)]);
      const matrix = new DOMMatrixReadOnly(css.transform === 'none' ? undefined : css.transform);
      return {opening:opacityCurve(entry),reveal:opacityCurve(reveal),revealMs:reveal?.effect.getTiming().duration,
        text:base.textContent,later:el.classList.contains('is-following-line'),isSung:el.classList.contains('is-sung'),
        active:el.classList.contains('is-active'),instant:el.classList.contains('is-instant'),
        fill:Number(cs.opacity), fillTime:cs.transitionDuration, fillColor:cs.color, color:shade.color, fadeMs:fade?.effect.getTiming().duration,
        fadeEasing:cs.transitionTimingFunction,
        clip:parseFloat(txt.style.getPropertyValue('--p'))||0, alpha:Number(shade.opacity)*Number(plain.opacity), parentAlpha:Number(css.opacity),
        scale:Math.hypot(matrix.a,matrix.b), x:matrix.e, y:matrix.f, heading:Math.atan2(matrix.b,matrix.a), at:entry?.currentTime,
        delay:css.animationDelay,duration:entry?.effect.getTiming().duration, animation:css.animationName,
        entryStart:entry?.effect.getKeyframes()[0].transform, entryEase:css.animationTimingFunction,
        float:float.animationName,bobMs:parseFloat(float.animationDuration)*1000,bobDelay:parseFloat(float.animationDelay),
        bob:parseFloat(css.getPropertyValue('--bob')), wob:parseFloat(css.getPropertyValue('--wob')),
        bobTiming:float.animationTimingFunction,bobDirection:float.animationDirection,bobCount:float.animationIterationCount,
        scaleTime:textStyle.transitionDuration,scaleEase:textStyle.transitionTimingFunction,
        emphasis:emphasis?.effect.getKeyframes().at(-1).transform,waitingTime:plain.transitionDuration,
        font:css.fontFamily,fontWeight:Number(css.fontWeight),lineHeight:parseFloat(css.lineHeight),fontSize:parseFloat(css.fontSize),
      };
    }));
  }
  async function setEntranceTime(time){
    await page.locator('#lyricsLayer .token').evaluateAll((nodes,ms)=>{
      for(const token of nodes) for(const el of [token,token.querySelector('.token-plain')]) {
        for(const anim of el.getAnimations()) if(anim.animationName?.startsWith('token-')) {
          anim.pause();
          anim.currentTime=ms==='34%' ? anim.effect.getTiming().duration*.34 : ms;
        }
      }
    }, time);
  }
  async function setFadeTime(word,time) {
    await page.locator('#lyricsLayer .token').evaluateAll((nodes,[text,ms])=>{
      const el=nodes.find(node=>node.querySelector('.base').textContent===text).querySelector('.fill');
      const fade=el.getAnimations().find(a=>a.transitionProperty==='opacity');
      if(!fade) throw Error('the completed ink did not start its visual fade');
      fade.pause();
      fade.currentTime=ms;
    }, [word,time]);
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
  assert.deepEqual(tokens[0].opening,[[0,.55],[.14,1],[1,1]],'song opener keeps its existing entrance');
  assert.ok(tokens[0].duration>=580&&tokens[0].duration<=740);
  assert.equal(tokens[0].waitingTime,'0.72s');
  assert.equal(await page.locator('#lyricsLayer').evaluate(el=>el.classList.contains('is-waiting')),true);
  await shot('first-line');
  await tick(1399); tokens=await props();
  assert.equal(tokens[0].text,'Opening'); assert.equal(tokens[0].active,true);
  // Previous line is still visible on its last beat, even for very close cues.
  await tick(1400); await setEntranceTime(0); tokens=await props();
  assert.deepEqual(tokens.map(x=>x.text),['Tap','snap']);
  assert.ok(tokens.every(x=>x.later && !x.instant && x.delay==='0s' && x.animation==='token-land'));
  assert.ok(tokens.every(x=>x.duration>=580 && x.duration<=740 && Math.abs(x.scale-.78)<.001));
  assert.notEqual(tokens[0].duration,tokens[1].duration,'each word gets a seeded duration');
  assert.ok(tokens.every(x=>x.entryEase==='cubic-bezier(0.16, 0.84, 0.32, 1.12)' && x.entryStart.includes('scale(0.78)')));
  assert.deepEqual(tokens.map(x=>x.active),[true,false]);
  assert.deepEqual(tokens.map(x=>x.fill),[1,0]);
  assert.ok(tokens.every(x=>x.parentAlpha===1 && x.alpha===0 && !x.opening.length));
  assert.ok(tokens.every(x=>x.scaleTime==='0.34s' && x.scaleEase==='cubic-bezier(0.2, 0.7, 0.3, 1)'));
  for(const [i,token] of tokens.entries()) {
    assert.deepEqual(token.reveal,[[0,0],[.34,1],[1,1]]);
    assert.ok(Math.abs(token.revealMs*.34-(i?60:30))<.05);
    assert.equal(token.float,'token-bob');
    assert.equal(token.bobTiming,'ease-in-out');
    assert.equal(token.bobDirection,'alternate');
    assert.equal(token.bobCount,'infinite');
    assert.ok(token.bobMs>=6500&&token.bobMs<=12000);
    assert.ok(token.bobDelay<=0&&token.bobDelay>=-8);
    assert.ok(token.bob<=-3.5&&token.bob>=-9);
    assert.ok(Math.abs(token.wob)<=1);
    assert.equal(token.fillColor,'rgb(255, 214, 107)');
    assert.equal(token.color,'rgb(247, 242, 231)');
    assert.ok(token.font.includes('Noto Sans SC'));
    assert.ok(Math.abs(token.lineHeight/token.fontSize-1.04)<.001);
    assert.ok(token.fontWeight>=500&&token.fontWeight<=900);
  }
  await tick(1430);await setEntranceTime(30);tokens=await props();
  assert.ok(tokens[0].clip>=45&&tokens[0].clip<=55);
  assert.ok(tokens[0].alpha>.95&&tokens[0].scale<.95,'white glyph is readable while the word is still landing');
  assert.equal(tokens[0].fill,1,'ink is not dimmed by the white reveal');
  await shot('quick-words');
  await tick(1460);tokens=await props();
  assert.deepEqual(tokens.map(x=>x.active),[false,true]);
  assert.equal(tokens[0].clip,100,'the just-finished word fades from a complete clip');
  assert.equal(tokens[0].fadeMs,340);
  assert.equal(tokens[0].fadeEasing,'ease');
  assert.equal(tokens[1].fill,1,'the next 60 ms word is already painting');
  assert.equal(tokens[1].clip,0);
  await setFadeTime('Tap',100); tokens=await props();
  assert.ok(tokens[0].fill>0&&tokens[0].fill<1);
  assert.equal(tokens[1].fill,1);
  await setFadeTime('Tap',340); assert.equal((await props())[0].fill,0);
  await tick(1519);assert.equal((await props())[1].active,true);
  await tick(1520);tokens=await props();
  assert.deepEqual(tokens.map(x=>x.text),['Turn'],'no ghost of the old line is left to fade');
  assert.equal(tokens[0].active,true);
  assert.ok(Math.abs(tokens[0].revealMs*.34-40)<.05&&tokens[0].duration>=580);
  await tick(1599);assert.equal((await props())[0].text,'Turn');
  // The existing 100 ms display lead only previews empty gaps; not one
  // lyric character may be marked sung before its actual media timestamp.
  await tick(1600);await setEntranceTime('34%');tokens=await props();
  assert.deepEqual(tokens.map(x=>x.text),['Quiet','now']);
  assert.ok(tokens.every(x=>!x.active && x.fill===0 && x.delay==='0s' && Math.abs(x.alpha-.96)<.001));
  assert.ok(tokens.every(x=>Math.abs(x.revealMs-x.duration)<1),'the slow line uses the full reveal envelope');
  await setEntranceTime(80); const before=await props();
  await tick(1699);assert.equal((await props())[0].fill,0);
  await tick(1700);tokens=await props();
  assert.equal(tokens[0].active,true);
  assert.equal(tokens[0].fill,1);
  assert.equal(tokens[0].emphasis,'scale(1.035)');
  assert.equal(tokens[0].at,before[0].at,'opening the ink does not restart the outer animation');
  assert.equal(tokens[0].alpha,before[0].alpha,'the white reveal does not jump when a note starts');
  assert.deepEqual(tokens.map(x=>[x.x,x.y,x.heading]),before.map(x=>[x.x,x.y,x.heading]));
  await tick(1840);await setEntranceTime(180);tokens=await props();
  assert.ok(tokens.every(x=>x.alpha<=.96),'overshoot belongs to position, not to glyph brightness');
  await shot('normal-word');
  await setEntranceTime(350); tokens=await props();
  assert.ok(tokens.some(x=>x.scale>1),'the reference easing gently overshoots');
  await setEntranceTime(740);tokens=await props();
  assert.ok(tokens.every(x=>Math.abs(x.scale-1)<.001&&Math.abs(x.alpha-.96)<.001));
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
  // The same submitted timeline still interprets an explicitly configured
  // +50 ms per-track correction, never a new implicit global advance.
  const E=state('E',5,1350,'paused');
  await emit('player',E);await ready('E',5,seq);
  tokens=await props(); assert.equal(tokens[0].text,'Opening');
  await emit('player',{...E,lyricAdvanceMs:50});tokens=await props();
  assert.deepEqual(tokens.map(x=>[x.text,x.active,x.clip]),[['Tap',true,0],['snap',false,0]]);
  // Reduced motion keeps the same music clock and color but has no entry,
  // float, emphasis or visual fade on later natural line changes.
  await page.emulateMedia({reducedMotion:'reduce'});
  await emit('player',state('F',6,0));await ready('F',6,seq);
  await tick(3240);tokens=await props();
  assert.deepEqual(tokens.map(x=>[x.text,x.fill]),[['Tap',1],['snap',0]]);
  assert.ok(tokens.every(x=>x.animation==='none'&&x.float==='none'&&!x.reveal&&x.alpha===.96));
  await tick(3300);tokens=await props();
  assert.deepEqual(tokens.map(x=>[x.text,x.fill]),[['Tap',0],['snap',1]]);
  await page.emulateMedia({reducedMotion:'no-preference'});
  await emit('player',state('G',7,0));await ready('G',7,seq);
  await tick(4780);tokens=await props();
  assert.equal(tokens[1].active,true);assert.ok(tokens[1].clip>30);
  await page.evaluate(()=>{window.fixture.lastWord=document.querySelector('#lyricsLayer .token:last-child');});
  await emit('player', state('G',7,1410));tokens=await props();
  assert.equal(tokens[1].active,false);
  assert.equal(tokens[1].clip,0,'a small backward correction clears the future word even while its alpha fades');
  assert.equal(await page.evaluate(()=>window.fixture.lastWord===document.querySelector('#lyricsLayer .token:last-child')),true);
  assert.deepEqual(errors,[]);
  t.diagnostic('True Chromium CSS: 580–740 ms seeded land without delay; 30/60 ms to full warm-white opacity on 60 ms words, 40 ms on an 80 ms word; finished accent fades in 340 ms without delaying the next cue. Tested rest, overshoot, seek, switching tracks, LRC, manual correction, and reduced motion against a synthetic media clock.');
});
