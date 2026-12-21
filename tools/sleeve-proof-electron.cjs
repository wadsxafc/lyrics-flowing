// Real offline Electron BrowserWindow, real production preload and renderer;
// private media and the real player are never opened.
'use strict';
const {app,BrowserWindow,ipcMain}=require('electron');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const out=path.resolve(process.env.SLEEVE_OUTPUT||path.join(os.tmpdir(),'fici-liner-proof'));
fs.mkdirSync(out,{recursive:true});
app.setPath('userData',fs.mkdtempSync(path.join(out,'profile-')));
app.disableHardwareAcceleration();
const step=60_000/76,durationMs=step*16;
const words=['风从黑海上来','把岸边的灯 逐一点亮','我们不必说话','潮声替我们 慢慢落款'];
const track={title:'潮汐手札',artist:'低岸 · LOW SHORE',songKey:'synthetic-low-shore',trackRevision:1,status:'paused',
 positionMs:0,positionRevision:1,positionSampledAt:Date.now(),durationMs,playbackRate:1,hasCover:true,
 coverDataUrl:'data:image/png;base64,'+fs.readFileSync(path.join(out,'low-shore.png')).toString('base64'),
 coverKey:'art:synthetic-low-shore',coverVersion:'fixture:1'};
const lines=words.map((text,i)=>{
 const start=i*step*4,end=(i+1)*step*4-110,a=Array.from(text),delta=(end-start)/a.length;
 return {text,start,end,words:a.map((t,j)=>({text:t,start:start+delta*j,end:start+delta*(j+1),duration:delta}))};
});
const lyric={songKey:track.songKey,trackRevision:1,status:'ready',source:'original synthetic poem',lines};
const packets=new Map();
ipcMain.handle('app:get-state',e=>packets.get(e.sender.id));
const pans=[],menus=[];
ipcMain.on('cover-pan:set',(e,...args)=>pans.push(args));
ipcMain.on('window:show-menu',(e,...args)=>menus.push(args));
ipcMain.on('layout:toggle',()=>{});
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const script=(w,s)=>w.webContents.executeJavaScript(s);
const locate=text=>'[...document.querySelectorAll(".token .base")].map(x=>x.textContent).join("").replace(/\\s+/g,"")==='+JSON.stringify(text.replace(/\s+/g,''));
async function check(w,expression,n){
 const end=Date.now()+9300;
 while(Date.now()<end){if(await script(w,expression))return;await wait(50);}
 throw Error(n+': '+await script(w,'JSON.stringify([document.body.className,document.body.dataset,[...document.images].map(x=>[x.complete,x.naturalWidth,getComputedStyle(x).opacity])])'));
}
async function win(edition,width=1100,height=650){
 const w=new BrowserWindow({width,height,show:true,useContentSize:true,frame:false,backgroundColor:'#1b1b1c',
  webPreferences:{contextIsolation:true,nodeIntegration:false,backgroundThrottling:false,preload:path.resolve(__dirname,'../preload.js')}});
 packets.set(w.webContents.id,{settings:{artworkView:edition,backdrop:'soft',lyricLayout:'center'},player:{...track,positionMs:step*5.45},lyrics:lyric});
 await w.loadFile(path.resolve(__dirname,'../src/index.html'));
 await check(w,'document.querySelector(".cover-img.is-visible")?.naturalWidth>0 && Number(getComputedStyle(document.querySelector(".cover-img.is-visible")).opacity)>.96','cover pixels decoded and faded in');
 await check(w,locate(words[1]),'line two');
 return w;
}
function player(w,pos,status='playing',rev=2,extras={}){
 w.webContents.send('player:state',{...track,status,positionMs:pos,positionSampledAt:Date.now(),positionRevision:rev,...extras});
}
async function picture(w,name){
 await script(w,'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
 w.webContents.invalidate();await w.capturePage();
 const im=await w.capturePage();assert.ok(!im.isEmpty(),name);fs.writeFileSync(path.join(out,name+'.png'),im.toPNG());
 return im;
}
async function run(){
 const old=await win('classic'),n=await win('sleeve');
 assert.equal(await script(old,'document.querySelector("#linerImprint").hidden'),true);
 assert.equal(await script(n,'document.body.dataset.artworkView'),'sleeve');
 for(const w of [old,n])player(w,step*5.45,'playing',2);
 await wait(160);
 await picture(old,'01-classic');
 const visualA=await picture(n,'02-liner-a');
 const fit=await script(n,'(()=>{const b=document.querySelector("#linerScore").getBoundingClientRect();return [...document.querySelectorAll(".token")].every(x=>{const r=x.getBoundingClientRect();return r.left>=b.left-3&&r.right<=b.right+3&&r.top>=b.top-3&&r.bottom<=b.bottom+3})})()');
 assert.ok(fit);
 await script(n,'window.kept=[...document.querySelectorAll(".token")]; document.querySelector("#linerFlip").click();0');
 assert.equal(await script(n,'document.body.dataset.linerFace'),'b');
 assert.ok(await script(n,'kept.every((x,i)=>x===document.querySelectorAll(".token")[i])'));
 await check(n,'getComputedStyle(document.querySelector(".cover-img.is-visible")).visibility==="hidden" && document.querySelector(".liner-face-label").textContent==="B 面"','actual B face rendered');
 await wait(250);const visualB=await picture(n,'03-liner-b');
 const red=image=>{const {width}=image.getSize();return image.toBitmap()[(181*width+220)*4+2];};
 assert.ok(red(visualA)>red(visualB)+65,'A must paint the moon and B the dark disc, not just set DOM attributes');

 n.webContents.send('settings:state',{artworkView:'classic'});
 await check(n,'document.querySelector("#linerImprint").hidden','back to classic');
 n.webContents.send('settings:state',{artworkView:'sleeve'});
 await check(n,'document.body.dataset.linerFace==="a"','opt-in restores A');
 player(n,step*13.4,'playing',3);
 await check(n,locate(words[3]),'ordinary seek');
 assert.equal(await script(n,'document.querySelectorAll(".token:not(.is-instant)").length'),0);
 player(n,0,'playing',4,{restartPositionRevision:4});
 await check(n,locate(words[0]),'confirmed repeat opening');
 assert.ok(await script(n,'parseFloat(document.querySelector(".token:not(.is-instant)").style.getPropertyValue("--in-delay"))>0'));
 await wait(790);await picture(n,'04-liner-opening');
 const small=await win('sleeve',560,360);
 assert.ok(await script(small,'document.querySelector("#linerScore").getBoundingClientRect().left>document.querySelector(".cover-stage").getBoundingClientRect().right'));
 const boxes=await script(small,`Object.fromEntries(['.liner-kicker','.cover-stage','#linerTitle','#linerArtist','#linerFlip','#linerScore','.liner-footer'].map(sel=>[sel,document.querySelector(sel).getBoundingClientRect().toJSON()]))`);
 const [k,art,title,artist,flip,score,footer]=Object.values(boxes);
 assert.ok(k.bottom<art.top&&art.bottom<title.top&&title.bottom<artist.top&&artist.bottom<flip.top&&flip.height>=32);
 assert.ok(art.right<score.left&&score.bottom<footer.top&&footer.right<=560);
 assert.ok(await script(small,'getComputedStyle(document.querySelector(".cover-stage")).cursor==="grab"'));
 const point=(r,x=.5,y=.5)=>[Math.round(r.left+r.width*x),Math.round(r.top+r.height*y)];
 const send=(type,xy,opts={})=>small.webContents.sendInputEvent({type,x:xy[0],y:xy[1],...opts});
 const click=async r=>{const pt=point(r);send('mouseMove',pt);await wait(55);send('mouseDown',pt,{button:'left',clickCount:1});send('mouseUp',pt,{button:'left',clickCount:1});await wait(100);};
 const drag=async r=>{const pt=point(r);send('mouseMove',pt);await wait(55);send('mouseDown',pt,{button:'left',clickCount:1});send('mouseMove',[pt[0]+15,pt[1]],{button:'left',modifiers:['leftButtonDown']});send('mouseUp',[pt[0]+20,pt[1]],{button:'left',clickCount:1});await wait(100);};
 await picture(small,'05-liner-small');
 await drag(score);
 assert.equal(pans.length,0,'lyrics surface must not change the crop');
 await drag(art);
 assert.equal(pans.length,1,'A face panning saves exactly once');
 const pan=await script(small,'document.querySelector(".cover-stage").style.getPropertyValue("--cover-pan-x")');
 assert.notEqual(pan,'50%');
 await click(flip);
 await check(small,'document.body.dataset.linerFace==="b" && document.activeElement.id==="linerFlip"','pointer flips at minimum size and retains focus');
 await drag(art);
 assert.equal(pans.length,1,'decorative B surface does not change the crop');
 await script(small,'document.querySelector("#linerFlip").focus();0');
 small.webContents.sendInputEvent({type:'keyDown',keyCode:'Space'});
 small.webContents.sendInputEvent({type:'keyUp',keyCode:'Space'});
 await check(small,'document.body.dataset.linerFace==="a"','Space flips back');
 assert.equal(await script(small,'document.querySelector(".cover-stage").style.getPropertyValue("--cover-pan-x")'),pan);
 await picture(small,'06-liner-small-panned');
 if(process.env.SLEEVE_VIDEO==='1'){
  old.close();small.close();
  const video=path.join(out,'frames');fs.mkdirSync(video,{recursive:true});
  player(n,0,'playing',5,{restartPositionRevision:5});
  let flipped=false,returned=false;
  const start=performance.now(),manifest=[];
  for(let i=0;i<Math.round(durationMs/1000*22);i++){
   const delay=i*1000/22-(performance.now()-start);if(delay>0)await wait(delay);
   const elapsed=performance.now()-start;if(elapsed>durationMs+80)break;
   if(!flipped&&elapsed>step*9.6){flipped=true;await script(n,'document.querySelector("#linerFlip").click()');}
   if(!returned&&elapsed>step*12){returned=true;await script(n,'document.querySelector("#linerFlip").click()');}
   const image=await n.capturePage();
   const file='frame-'+String(i+1).padStart(4,'0')+'.jpg';fs.writeFileSync(path.join(video,file),image.toJPEG(88));manifest.push([file,elapsed/1000]);
  }
  const list=manifest.flatMap(([f,t],i)=>["file '"+f+"'",'duration '+Math.max(.012,(manifest[i+1]?.[1]??durationMs/1000)-t).toFixed(5)]);list.push("file '"+manifest.at(-1)[0]+"'");
  fs.writeFileSync(path.join(video,'frames.txt'),list.join('\n')+'\n');
  console.log('Native captured frames:',manifest.length);
 }
 console.log('PASS native classic default / style IPC / A+B cover / bounds / preservation on flip / narrow / seek / preserved loop entrance');
}
app.whenReady().then(run).then(()=>app.exit(0),e=>{console.error(e);app.exit(1);});
