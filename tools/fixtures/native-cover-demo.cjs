'use strict';
// Local, non-production bootstrap for the isolated native cover demo. The
// headless executor cannot allocate Chromium's platform single-instance
// socket. Avoid that unrelated lock without changing app.js or package flags.
const { app } = require('electron');
const path = require('node:path');
const os = require('node:os');
const open = process.argv.find(x => x.startsWith('--profile='));
const profile = open && path.resolve(open.slice('--profile='.length));
if (!process.argv.includes('--demo') || !profile ||
    path.dirname(profile) !== path.resolve(os.tmpdir()) ||
    !/^(fici-cover-native-|fici-menu-native-)/.test(path.basename(profile))) {
  throw Error('The native demo requires its own temporary fixture profile.');
}
const root = path.resolve(__dirname, '../..');
app.setAppPath(root);
app.requestSingleInstanceLock = () => true;
const main = path.join(root,'main.js');
require(main);
