'use strict';
// Real BrowserWindow and renderer; original local demo cover. The mouse
// events come from Playwright so this never moves the user's real pointer.
const {_electron}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const root=path.resolve(__dirname,'..');
const executablePath=process.env.ELECTRON_PATH||require('electron');
const a={x:280,y:240};
const pause=ms=>new Promise(r=>setTimeout(r,ms));

async function launch(t, appRoot) {
  const profile=fs.mkdtempSync(path.join(os.tmpdir(),'fici-cover-native-'));
  const headless=!!process.env.ELECTRON_HEADLESS;
  const entry=headless?path.join(appRoot,'tools/fixtures/native-cover-demo.cjs'):appRoot;
  const app=await _electron.launch({executablePath,args:[entry,'--demo','--demo-state=paused','--demo-at=8000','--profile='+profile,
    ...(headless?['--ozone-platform=headless','--disable-gpu']:[])]});
  t.after(async()=>{try {await app.close();} finally {fs.rmSync(profile,{recursive:true,force:true});}});
  const page=await app.firstWindow();
  await page.waitForFunction(()=>document.querySelector('img.is-visible')?.naturalWidth>0);
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await app.evaluate(({ipcMain})=>{
    globalThis.__savedCrops=[];
    ipcMain.on('cover-pan:set',(_e,p)=>globalThis.__savedCrops.push(p));
  });
  await page.evaluate(()=>{
    const stage=document.querySelector('.cover-stage');
    const realSet=stage.style.setProperty.bind(stage.style);
    window.__drag={moves:0,writes:0,inputAt:null,firstPaintRequest:null};
    stage.style.setProperty=(property,value,...rest)=>{
      const test=window.__drag;
      if (property.startsWith('--cover-pan-') && stage.style.getPropertyValue(property)!==value) {
        test.writes++;
        test.firstPaintRequest ??= performance.now();
      }
      realSet(property,value,...rest);
    };
    window.addEventListener('pointerdown',e=>{
      window.__drag={id:e.pointerId,x:e.clientX,y:e.clientY,moves:0,writes:0,inputAt:null,firstPaintRequest:null};
    },true);
    window.addEventListener('pointermove',e=>{
      const q=window.__drag;
      if(q.id===e.pointerId&&(e.buttons&1)&&Math.hypot(e.clientX-q.x,e.clientY-q.y)>=4){
        q.inputAt ??=performance.now();
        q.moves++;
      }
    },true);
  });
  const state=()=>page.evaluate(()=>{
    const cover=document.querySelector('img.is-visible');
    const s=getComputedStyle(cover);
    const rt=cover.getBoundingClientRect();
    const factor=Math.max(cover.clientWidth/cover.naturalWidth,cover.clientHeight/cover.naturalHeight);
    return {
      pos:s.objectPosition.split(' ').map(parseFloat),
      overflowY:Math.max(0,factor*cover.naturalHeight-cover.clientHeight)*rt.height/cover.clientHeight,
      transform:s.transform, panning:document.body.classList.contains('is-cover-panning'),
      ...window.__drag,
    };
  });
  const bound=()=>app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].getBounds());
  const saves=()=>app.evaluate(()=>globalThis.__savedCrops.slice());
  return {app,page,state,bound,saves,profile,errors};
}

test('Preview 2 cancels cover pan for a quick drag instead of moving the picture',
  {timeout:16000,skip:!process.env.BEFORE_COVER_ROOT},async t=>{
    const {page,state,bound,saves}=await launch(t,process.env.BEFORE_COVER_ROOT);
    const origin=await bound();
    for(let i=0;i<10;i++){
      await page.mouse.move(a.x,a.y);await page.mouse.down();
      await page.mouse.move(a.x,a.y+36);await page.mouse.up();
      const s=await state();
      assert.deepEqual(s.pos,[50,50]);
      assert.equal(s.firstPaintRequest,null);
    }
    assert.deepEqual(await bound(),origin);
    assert.equal((await saves()).length,0);
    t.diagnostic('Preview 2 quick cover pulls: 0/10 changed the crop before release.');
  });

test('direct dragging pans only the cover, with no dwell or pre-threshold movement',
  {timeout:24000},async t=>{
    const {app,page,state,bound,saves,errors}=await launch(t,root);
    const original=await bound();
    const native=await page.locator('.window-drag').evaluate(el=>getComputedStyle(el).getPropertyValue('app-region')||
      getComputedStyle(el).getPropertyValue('-webkit-app-region'));
    assert.equal(native,'drag');
    const measurements=[];
    let expectedSaves=0;
    for(let i=0;i<10;i++){
      const before=await state();
      await page.mouse.move(a.x,a.y);await page.mouse.down();
      await page.mouse.move(a.x,a.y+3);
      const wiggle=await state();
      assert.deepEqual(wiggle.pos,before.pos);
      assert.equal(wiggle.panning,false);
      await page.mouse.move(a.x,a.y+(i%2 ? -36 : 36));
      const drag=await state();
      assert.ok(drag.panning&&Math.abs(drag.pos[1]-before.pos[1])>1);
      assert.ok(drag.firstPaintRequest>=drag.inputAt,'actual crop style updated during the movement event');
      assert.equal(drag.transform,before.transform,'paused cover zoom stays unchanged');
      assert.equal(drag.pos[0],before.pos[0],'no horizontal overflow');
      measurements.push(drag.firstPaintRequest-drag.inputAt);
      assert.equal((await saves()).length,expectedSaves,'not sent during drag');
      await page.mouse.up();
      expectedSaves++;
      assert.equal((await saves()).length,expectedSaves,'one message on release');
      assert.equal((await state()).panning,false);
    }
    assert.deepEqual(await bound(),original,'the OS window never moves');
    // A normal click works immediately. It does not implicitly reset the crop.
    const beforeClick=await state();
    await page.mouse.click(a.x,a.y);
    assert.deepEqual((await state()).pos,beforeClick.pos);
    assert.equal((await saves()).length,expectedSaves);
    assert.deepEqual(errors,[]);
    const sorted=measurements.sort((a,b)=>a-b);
    const p=q=>+sorted[Math.ceil(q*sorted.length)-1].toFixed(2);
    assert.ok(p(.95)<20);
    t.diagnostic('10/10 quick cover drags; DOM threshold to style update p50='+p(.50)+' ms, p95='+p(.95)+' ms (Linux Electron, not a display/Windows latency).');
    // Headless native fullscreen may not receive mouse clicks. Exercise its
    // real renderer branch and IPC in a simulated fullscreen view instead.
    await page.evaluate(()=>window.dispatchEvent(new FocusEvent('focus')));
    await page.waitForTimeout(335);
    const layout=await page.evaluate(({x,y})=>{
      const before=document.body.dataset.lyricLayout;
      document.body.classList.add('is-fullscreen');
      const el=document.getElementById('app');
      for(const type of ['pointerdown','pointerup'])el.dispatchEvent(new PointerEvent(type,{
        bubbles:true,pointerId:23,pointerType:'mouse',isPrimary:true,clientX:x,clientY:y,
        button:0,buttons:type==='pointerdown'?1:0}));
      el.dispatchEvent(new MouseEvent('click',{bubbles:true,button:0,clientX:x,clientY:y,detail:1}));
      return before;
    },a);
    await page.waitForFunction(old=>document.body.dataset.lyricLayout!==old,layout,{timeout:3000});
    assert.equal((await saves()).length,expectedSaves,'a simple fullscreen-layout click never saves a crop');
  });

test('burst coalesces in Chromium, final release commits newest point, outside capture stays clamped',
  {timeout:18000},async t=>{
    const {app,page,state,saves,profile,errors}=await launch(t,root);
    await page.mouse.move(a.x,a.y);await page.mouse.down();
    await page.mouse.move(a.x,a.y+12);
    const burst=await page.evaluate(async a=>{
      const v=window.__drag;
      const before=v.writes;
      const fire=(type,y,buttons)=>window.dispatchEvent(new PointerEvent(type,{bubbles:true,
        pointerType:'mouse',pointerId:v.id,isPrimary:true,button:type==='pointerup'?0:-1,
        buttons,clientX:a.x,clientY:y}));
      for(let i=13;i<=76;i++)fire('pointermove',a.y+i,1);
      const sync=v.writes-before;
      await new Promise(resolve=>requestAnimationFrame(()=>resolve()));
      return {sync, painted:v.writes-before};
    },a);
    assert.deepEqual(burst,{sync:0,painted:1},'all 64 queued events produce one crop update at paint');
    assert.equal((await saves()).length,0);
    const positioned=await state();
    // Last pointerup position doesn't have a preceding move at this coordinate.
    const finalY=a.y+95;
    await page.evaluate(({x,y})=>{
      window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerType:'mouse',
        pointerId:window.__drag.id,isPrimary:true,clientX:x,clientY:y,button:0,buttons:0}));
    },{x:a.x,y:finalY});
    const final=await state();
    assert.ok(Math.abs(final.pos[1]-Math.max(0,50-95/positioned.overflowY*100))<.012);
    assert.ok(final.pos[1]<positioned.pos[1]);
    assert.equal((await saves()).length,1);
    await page.mouse.up();
    assert.equal((await saves()).length,1,'no duplicate release update');
    // On a new gesture, cross the content edge with the original capture.
    await page.mouse.move(a.x,a.y);await page.mouse.down();
    const below=(await page.evaluate(()=>window.innerHeight))+40;
    await page.mouse.move(a.x,below);
    const captured=await page.evaluate(()=>document.getElementById('app').hasPointerCapture(window.__drag.id));
    assert.equal(captured,true);
    await page.mouse.up();
    assert.equal((await state()).pos[1],0,'bounded crop even far outside');
    assert.equal((await saves()).length,2);
    const view=(await state()).pos;
    await page.mouse.move(a.x,a.y+80);
    await pause(500);
    assert.deepEqual((await state()).pos,view,'release stops all later pointer movement');
    const stored=JSON.parse(fs.readFileSync(path.join(profile,'window-state.json'),'utf8')).coverPans['demo:cover'];
    assert.deepEqual([stored.x,stored.y],view,'main persisted only the final crop');
    assert.deepEqual(errors,[]);
    t.diagnostic('64 events coalesced into one property change, no IPC until pointer release; final drop works beyond the window.');
  });
