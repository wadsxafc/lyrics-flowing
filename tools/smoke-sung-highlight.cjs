'use strict';
// Native menu, preload, real renderer/CSS and isolated test profiles only.
const {_electron}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {pathToFileURL}=require('node:url');
const root=path.resolve(__dirname,'..');
const exe=process.env.ELECTRON_PATH||require('electron');
const flags=process.env.ELECTRON_HEADLESS ? ['--ozone-platform=headless','--disable-gpu'] : [];
const label='唱过的字保持高亮';

async function launch(entry,profile,...args) {
  return _electron.launch({executablePath:exe,args:[entry,'--profile='+profile,...args,...flags]});
}
async function hookMenu(app) {
  await app.evaluate(({Menu})=>{
    globalThis.__menuCount=0;
    Menu.prototype.popup=function(){globalThis.__shownMenu=this;globalThis.__menuCount++;};
  });
}
async function waitMenu(app,min) {
  for(let n=0;n<50;n++) {
    const observed=await app.evaluate((_,name)=>{
      const match=globalThis.__shownMenu?.items.filter(item=>item.label===name)||[];
      return {count:globalThis.__menuCount,items:match.map(({type,checked})=>({type,checked}))};
    },label);
    if(observed.count>=min)return observed.items;
    await new Promise(r=>setTimeout(r,12));
  }
  assert.fail('the main-process native window menu did not open');
}
async function clickCheck(app) {
  await app.evaluate(({BrowserWindow},name)=>{
    const win=BrowserWindow.getAllWindows()[0];
    globalThis.__shownMenu.items.find(item=>item.label===name).click({},win,win.webContents);
  },label);
}

const demoEntry=process.env.ELECTRON_HEADLESS ? path.join(root,'tools/fixtures/native-cover-demo.cjs') : root;
test('right-click and Alt+M share the saved opt-in; reopening retains completed ink', {timeout:35000},async t=>{
  const profile=fs.mkdtempSync(path.join(os.tmpdir(),'fici-menu-native-'));
  t.after(()=>fs.rmSync(profile,{recursive:true,force:true}));
  // This also exercises migration of a profile without the new setting.
  const prefsFile=path.join(profile,'window-state.json');
  fs.writeFileSync(prefsFile,JSON.stringify({lyricLayout:'edge',backdrop:'sharp'}));
  const entry=()=>launch(demoEntry,profile,'--demo','--demo-state=paused','--demo-at=19200');
  const first=await entry();
  try {
    const page=await first.firstWindow();
    await page.waitForSelector('#lyricsLayer .is-active',{state:'attached'});
    assert.equal(await page.locator('#lyricsLayer .is-sung').count(),0);
    await hookMenu(first);
    await page.mouse.click(250,220,{button:'right'});
    assert.deepEqual(await waitMenu(first,1),[{type:'checkbox',checked:false}]);
    await clickCheck(first);
    await page.waitForSelector('#lyricsLayer .is-sung',{state:'attached'});
    assert.equal(await page.locator('#lyricsLayer .is-sung.is-active').count(),0);
    const state=JSON.parse(fs.readFileSync(prefsFile,'utf8'));
    assert.equal(state.keepSungHighlight,true);
    assert.equal(state.lyricLayout,'edge');
    assert.equal(state.backdrop,'sharp');
    await page.keyboard.press('Alt+m');
    assert.deepEqual(await waitMenu(first,2),[{type:'checkbox',checked:true}]);
  } finally {await first.close();}
  const second=await entry();
  try {
    const page=await second.firstWindow();
    await page.waitForSelector('#lyricsLayer .is-sung',{state:'attached'});
    await hookMenu(second);
    await page.keyboard.press('Alt+m');
    assert.deepEqual(await waitMenu(second,1),[{type:'checkbox',checked:true}]);
    await clickCheck(second);
    await page.waitForSelector('#lyricsLayer .is-sung',{state:'detached'});
    assert.equal(JSON.parse(fs.readFileSync(prefsFile,'utf8')).keepSungHighlight,false);
  } finally {await second.close();}
});

const KRC=[
  {start:0,end:700,text:'Opening'},
  {start:1000,end:2300,text:'Alpha Beta Gamma',words:[
    {text:'Alpha',start:1000,end:1250},{text:' Beta',start:1320,end:1620},{text:' Gamma',start:1800,end:2200},
  ]},
  {start:2600,end:3400,text:'Next',words:[{text:'Next',start:2600,end:3400}]},
];

test('finished colour follows the current KRC or LRC clock; no other line/track is painted', {timeout:35000},async t=>{
  const profile=fs.mkdtempSync(path.join(os.tmpdir(),'fici-motion-fixture-'));
  const app=await launch(path.join(__dirname,'fixtures/lyric-entry-window.cjs'),profile);
  t.after(async()=>{try {await app.close();} finally {fs.rmSync(profile,{recursive:true,force:true});}});
  const page=await app.firstWindow();
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(()=>{
    let now=0,queue=[],player,lyrics,settings;
    Object.defineProperty(performance,'now',{value:()=>now});
    window.requestAnimationFrame=cb=>{queue.push(cb);return queue.length;};
    window.lyricWindow={onPlayer:cb=>{player=cb;},onLyrics:cb=>{lyrics=cb;},onSettings:cb=>{settings=cb;}};
    window.fixture={p:s=>player(s),l:s=>lyrics(s),s:s=>settings(s),frame(ms){
      now+=ms;const batch=queue;queue=[];for(const cb of batch)cb(now);
    }};
  });
  await page.goto(pathToFileURL(path.join(root,'src/index.html')).href);
  await page.evaluate(()=>document.fonts.ready);
  const emit=(key,value)=>page.evaluate(([k,v])=>window.fixture[k](v),[key,value]);
  let songKey='A',trackRevision=1,positionRevision=0;
  const move=(positionMs,status='paused')=>emit('p',{positionMs,status,positionRevision:++positionRevision,
    songKey,trackRevision,durationMs:12000,title:songKey});
  const lyrics=(lines,format='krc')=>emit('l',{songKey,trackRevision,status:'ready',lines,format});
  const props=()=>page.locator('#lyricsLayer .token').evaluateAll(nodes=>nodes.map(node=>{
    const text=node.querySelector('.token-text'), fill=getComputedStyle(node.querySelector('.fill'));
    return {word:node.querySelector('.base').textContent,sung:node.classList.contains('is-sung'),
      active:node.classList.contains('is-active'),opacity:fill.opacity,color:fill.color,
      retained:fill.getPropertyValue('--sung-progress'),transform:getComputedStyle(text).transform,
      progress:parseFloat(text.style.getPropertyValue('--p')),y:node.offsetTop};
  }));
  const flags=async()=> (await props()).map(x=>[x.word,x.sung,x.active]);

  await move(1500);await lyrics(KRC);
  assert.deepEqual(await flags(),[['Alpha',false,false],['Beta',false,true],['Gamma',false,false]]);
  await page.evaluate(()=>{window.fixture.firstNode=document.querySelector('#lyricsLayer .token');});
  await emit('s',{keepSungHighlight:true});
  assert.equal(await page.evaluate(()=>window.fixture.firstNode===document.querySelector('#lyricsLayer .token')),true,
    'toggling while paused must not re-create or re-animate the line');
  let tokens=await props();
  assert.deepEqual(await flags(),[['Alpha',true,false],['Beta',false,true],['Gamma',false,false]]);
  assert.equal(tokens[0].retained,'100%');assert.equal(tokens[0].opacity,'1');
  assert.equal(tokens[0].color,tokens[1].color);assert.equal(tokens[0].transform,'none');
  assert.ok(tokens[1].progress>58&&tokens[1].progress<62,'KRC Beta stays on the original 1320–1620 cue');
  const paint=list=>list.map(({word,sung,active,progress})=>[word,sung,active,progress]);
  await emit('frame',500);
  assert.deepEqual(paint(await props()),paint(tokens),'a paused clock must not colour any more words');

  await move(1700);
  assert.deepEqual(await flags(),[['Alpha',true,false],['Beta',true,false],['Gamma',false,false]]);
  await move(1120);
  assert.deepEqual(await flags(),[['Alpha',false,true],['Beta',false,false],['Gamma',false,false]],'same-line backward seek clears later words');
  await move(2520,'playing');await emit('frame',1);
  assert.deepEqual(await flags(),[['Next',false,false]],'an early entrance does not paint the next line');
  await emit('frame',80);
  assert.deepEqual(await flags(),[['Next',false,true]]);
  songKey='B';trackRevision++;
  await move(0,'paused');
  assert.equal((await props()).some(x=>x.sung||x.active),false,'no colour carries through loading a different song');
  await lyrics([{start:0,end:4000,text:'Snow falls'}],'lrc');
  await move(2400);
  assert.deepEqual(await flags(),[['Snow',true,false],['falls',false,true]],'line-only lyrics retain their existing inferred sweep');
  await emit('s',{keepSungHighlight:false});
  assert.deepEqual(await flags(),[['Snow',false,false],['falls',false,true]]);

  const text=Array.from({length:48},(_,i)=>'column'+(i+10)).join(' ');
  await emit('s',{keepSungHighlight:true});
  songKey='C';trackRevision++;await move(8400);await lyrics([{start:0,end:10000,text}],'lrc');
  await page.waitForSelector('.compact-lyric',{state:'attached'});
  tokens=await props();
  assert.ok(new Set(tokens.filter(x=>x.sung).map(x=>x.y)).size>=2,'wrapped reading retains completed words on multiple visual rows');
  assert.ok(tokens.some(x=>!x.sung),'words beyond the current time stay unretained');
  assert.deepEqual(errors,[]);
});
