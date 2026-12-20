'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('lyricWindow', {
  onPlayer: (callback) => subscribe('player:state', callback),
  onLyrics: (callback) => subscribe('lyrics:state', callback),
  onPlaybackSnapshot: (callback) => subscribe('app:playback-snapshot', callback),
  onSettings: (callback) => subscribe('settings:state', callback),
  onWindowState: (callback) => subscribe('window:state', callback),
  getInitialState: () => ipcRenderer.invoke('app:get-state'),
  // A left click on a maximized window flips between centered and edge lyrics.
  toggleLayout: () => ipcRenderer.send('layout:toggle'),
  // Remember the user's chosen crop position for this album artwork.
  setCoverPan: (key, x, y) => ipcRenderer.send('cover-pan:set', { key, x, y }),
  // Right-clicking the lyric window offers the same menu as its visible settings button.
  showWindowMenu: origin => ipcRenderer.send('window:show-menu',origin==='button'?'button':'cursor'),
});
