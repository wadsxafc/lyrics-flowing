'use strict';
// Isolated renderer QA host; no player, tray, or user profile is touched.
const {app,BrowserWindow}=require('electron');
const path=require('node:path'),os=require('node:os');
const dir=process.argv.find(arg=>arg.startsWith('--profile='))?.slice(10);
if(!dir || path.dirname(path.resolve(dir))!==path.resolve(os.tmpdir()) ||
   !path.basename(dir).startsWith('fici-motion-fixture-')) throw Error('temporary profile required');
app.setPath('userData',dir);
app.disableHardwareAcceleration();
let win;
app.whenReady().then(()=>{
  win=new BrowserWindow({width:820,height:480,useContentSize:true,frame:false,
    webPreferences:{nodeIntegration:false,contextIsolation:true,sandbox:true,backgroundThrottling:false}});
  win.loadURL('about:blank');
});
app.on('window-all-closed',()=>app.quit());
