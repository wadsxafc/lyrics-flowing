'use strict';
// Local, non-production bootstrap for the isolated native cover demo. The
// headless executor cannot allocate Chromium's platform single-instance
// socket. Avoid that unrelated lock without changing app.js or package flags.
const { app } = require('electron');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const open = process.argv.find(x => x.startsWith('--profile='));
const profile = open && path.resolve(open.slice('--profile='.length));
if (!process.argv.includes('--demo') || !profile ||
    path.dirname(profile) !== path.resolve(os.tmpdir()) ||
    !path.basename(profile).startsWith('fici-cover-native-')) {
  throw Error('The cover demo requires its own temporary fixture profile.');
}
const root = path.resolve(__dirname, '../..');
app.setAppPath(root);
app.requestSingleInstanceLock = () => true;
const main = path.join(root,'main.js');
const originalLoad = Module._load;
class DemoTray extends EventEmitter {
  setToolTip() {}
  setContextMenu() {}
  displayBalloon() {}
  destroy() {}
}
// A headless Linux build has no system tray display. Everything related to
// BrowserWindow, IPC, DOM, disk persistence and audio state stays real.
Module._load = function (request,parent) {
  const value=originalLoad.apply(this, arguments);
  return request==='electron' && parent?.filename===main ? {...value, Tray:DemoTray} : value;
};
try { require(main); } finally { Module._load=originalLoad; }
