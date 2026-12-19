'use strict';
// A tiny offline transport, not an audio player. All layout, timing,
// highlighting and cover treatment come from the production renderer.
(() => {
  const fixture = JSON.parse(document.getElementById('demo-data').textContent);
  const { lines, coverDataUrl, durationMs } = fixture;
  const callbacks = {};
  let base = 0, anchor = performance.now(), playing = false, layout = 'edge';
  const position = () => Math.min(durationMs, base + (playing ? performance.now() - anchor : 0));
  const track = cover => ({ songKey: 'offline-demo', title:'留一盏灯', artist:'浮词', status:playing?'playing':'paused',
    positionMs:position(),durationMs,hasCover:true,coverVersion:'demo',...(cover?{coverDataUrl}:{}),source:'demo' });
  const lyrics = {songKey:'offline-demo',status:'ready',lines,source:'demo',format:'lrc',hasWordTiming:false};
  const subscribe = key => cb => { callbacks[key]=cb; };
  function toggleLayout() {
    layout = layout === 'edge' ? 'center' : 'edge';
    controls.layout.textContent = layout === 'edge' ? '四周' : '集中';
    controls.layout.setAttribute('aria-label',layout === 'edge' ? '四周布局，点击切换为集中' : '集中布局，点击切换为四周');
    callbacks.settings?.({lyricLayout:layout});
  }
  function present() {
    controls.play.textContent = playing ? '暂停' : '播放';
    controls.play.setAttribute('aria-pressed',String(playing));
    controls.status.textContent = playing ? '播放中' : '已暂停';
    controls.seek.value = position();
    const secs = Math.floor(position()/1000);
    const total = Math.floor(durationMs/1000);
    controls.clock.textContent = secs+' / '+total+' 秒';
    controls.seek.setAttribute('aria-valuetext',secs+' 秒');
  }
  function move(ms) { base = Math.max(0,Math.min(durationMs,ms)); anchor=performance.now(); }
  function toggle() {
    const now=position();
    move(now >= durationMs ? 0 : now); playing=!playing; present();callbacks.player?.(track(false));
  }
  function seek(ms) { move(ms);present();callbacks.player?.(track(false)); }
  const controls = Object.fromEntries(['play','previous','next','layout','seek','clock','status']
    .map(id=>[id,document.getElementById('demo-'+id)]));
  controls.seek.max=durationMs;
  controls.play.addEventListener('click',toggle);
  controls.layout.addEventListener('click',toggleLayout);
  controls.previous.addEventListener('click',()=>{
    const at=position(), last=lines.filter(row=>row.start<at-400).at(-1);
    seek(last?last.start:0);
  });
  controls.next.addEventListener('click',()=>{const row=lines.find(line=>line.start>position()+50);seek(row?row.start:durationMs);});
  controls.seek.addEventListener('input',()=>seek(Number(controls.seek.value)));
  document.addEventListener('keydown',event=>{
    if (event.code==='Space' && !['BUTTON','INPUT'].includes(event.target.tagName)) {event.preventDefault();toggle();}
  });
  setInterval(()=>{
    if (!playing) return;
    if (position()>=durationMs){move(durationMs);playing=false;}
    present();callbacks.player?.(track(false));
  },120);
  window.lyricWindow={onPlayer:subscribe('player'),onLyrics:subscribe('lyrics'),onSettings:subscribe('settings'),
    onWindowState:()=>{},getInitialState:async()=>({player:track(true),lyrics,settings:{lyricLayout:layout,backdrop:'soft'},
      window:{maximized:false,fullscreen:false}}),toggleLayout,showWindowMenu:()=>{}};
  present();
})();
