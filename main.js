'use strict';

const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, screen, nativeTheme, dialog } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { LocalLyricsStore, createLyricActions } = require('./backend/local-lyrics');
const { PlayerService } = require('./backend/player.js');
const coverPositions = require('./backend/cover-positions.js');
const { SongAlignmentStore, STEP_MS, LIMIT_MS, alignmentLabel } = require('./backend/lyric-alignment');

const APP_NAME = '浮词';
const MIN_WINDOW_WIDTH = 560;
const MIN_WINDOW_HEIGHT = 360;
const DEFAULT_WINDOW_WIDTH = 920;
const DEFAULT_WINDOW_HEIGHT = 560;

// The pure-colour canvas from the reference design: RGB(27, 27, 28).
const FALLBACK_BG = '#1b1b1c';

const args = parseArgs(process.argv.slice(1));
const screenshotMode = !!args.screenshot;
const demoMode = !!args.demo;
const debugMode = !!args.verbose || screenshotMode;

app.setName(APP_NAME);
const dataDirInfo = configureDataDirectory();
if (process.platform === 'win32') {
  app.setAppUserModelId('com.fici.lyricwindow');
  nativeTheme.themeSource = 'dark';

  // Keep the lyric clock and animation frame loop alive when another window
  // covers us. Chromium otherwise treats the window as occluded/backgrounded,
  // stops requestAnimationFrame, and the displayed lyrics fall behind audio.
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
  app.commandLine.appendSwitch('disable-background-timer-throttling');
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
}

if (!screenshotMode) {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
  } else {
    app.on('second-instance', () => {
      if (mainWindow) showWindow();
    });
  }
}

let mainWindow = null;
let tray = null;
let service = null;
let activeLyrics = null;
let localLyrics = null;
let lyricActions = null;
let songAlignment = null;
let isQuitting = false;
let releaseUpdater = null;
let rendererReady = false;
let lastSentCoverVersion = null;
let lastTooltip = '';
let lastStateForBootstrap = null;

// Artwork from the current song, plus the last artwork that was ever shown.
// The latter is persisted so a freshly opened/idle window can keep showing the
// album sleeve from the previous session instead of a blank/gradient canvas.
let lastCover = null; // { buffer, mime, hash }
let lastPersistedServiceCoverVersion = '';

let windowState = {
  bounds: null,
  maximized: false,
  alwaysOnTop: false,
  closeHintShown: false,
  autoUpdate: true, lastUpdateCheck: 0,
  backdrop: 'soft',
  lyricLayout: 'center',
  coverPans: {},
};

const BACKDROP_PRESETS = new Set(['sharp', 'soft', 'hazy']);
const LYRIC_LAYOUT_PRESETS = new Set(['center', 'edge']);

let saveTimer = null;
let screenshotTimer = null;

// ---------------------------------------------------------------------------
// Arguments and logging
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const out = {};
  for (const raw of argv) {
    if (!raw || !raw.startsWith('--')) continue;
    const body = raw.slice(2);
    const eq = body.indexOf('=');
    if (eq === -1) out[body] = true;
    else out[body.slice(0, eq)] = body.slice(eq + 1);
  }
  return out;
}

function parseSize(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const m = /^(\d{3,5})x(\d{3,5})$/i.exec(value.trim());
  if (!m) return fallback;
  return {
    width: Math.max(MIN_WINDOW_WIDTH, Math.min(6000, Number(m[1]))),
    height: Math.max(MIN_WINDOW_HEIGHT, Math.min(4000, Number(m[2]))),
  };
}

function probeWritableDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const probe = path.join(dir, `.write-test-${process.pid}-${Date.now()}`);
  fs.writeFileSync(probe, 'ok', 'utf8');
  fs.unlinkSync(probe);
  return true;
}

/**
 * Pick the user-data directory before Electron starts Chromium's profile.
 * Normal installs use %APPDATA%\浮词.  If that location is read-only (locked-down
 * machines, sandboxed test harnesses), keep the app portable by storing its
 * settings, cache and logs next to the executable instead of crashing.
 */
function configureDataDirectory() {
  if (args.profile) {
    const requested = path.resolve(String(args.profile));
    try {
      probeWritableDirectory(requested);
      app.setPath('userData', requested);
      return { path: requested, fallback: false };
    } catch {
      /* fall through to the normal candidates */
    }
  }

  const preferred = path.join(app.getPath('appData'), APP_NAME);
  const exeDir = path.dirname(app.getPath('exe'));
  const candidates = [
    preferred,
    path.join(exeDir, `${APP_NAME}-data`),
    path.join(os.homedir(), `${APP_NAME}-data`),
    path.join(os.tmpdir(), APP_NAME),
  ];
  for (const candidate of candidates) {
    try {
      if (probeWritableDirectory(candidate)) {
        app.setPath('userData', candidate);
        return { path: candidate, fallback: candidate !== preferred };
      }
    } catch { /* try the next one */ }
  }
  // Let Electron resolve its own fallback; this is the last resort.
  return { path: app.getPath('userData'), fallback: false };
}

function log(...parts) {
  const text = parts
    .map((p) => (typeof p === 'string' ? p : p instanceof Error ? p.stack || p.message : JSON.stringify(p)))
    .join(' ');
  const line = `[${new Date().toISOString()}] ${text}`;
  try {
    const dir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'main.log'), line + '\n', 'utf8');
  } catch { /* file logging must never break the app */ }
  if (debugMode) {
    try { process.stdout.write(line + '\n'); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// Last album artwork (persisted across sessions)
// ---------------------------------------------------------------------------
function lastCoverMetaPath() {
  return path.join(app.getPath('userData'), 'last-cover.json');
}

function loadLastCover() {
  try {
    const meta = JSON.parse(fs.readFileSync(lastCoverMetaPath(), 'utf8'));
    if (!meta || typeof meta.file !== 'string' || !meta.mime) return;
    if (path.basename(meta.file) !== meta.file) return;
    const bytes = fs.readFileSync(path.join(app.getPath('userData'), meta.file));
    if (!bytes.length) return;
    const hash = crypto.createHash('md5').update(bytes).digest('hex');
    if (meta.hash && meta.hash !== hash) return;
    const key = coverPositions.normalizeCoverKey(meta.key) || `last:${hash}`;
    lastCover = { buffer: bytes, mime: meta.mime, hash, key };
    log('last artwork loaded', bytes.length, meta.mime);
  } catch {
    lastCover = null;
  }
}

function persistLastCover(cover) {
  if (!cover || !cover.buffer || !cover.buffer.length) return;
  const buffer = cover.buffer;
  const hash = crypto.createHash('md5').update(buffer).digest('hex');
  const mime = cover.mime || 'image/jpeg';
  const key = coverPositions.normalizeCoverKey(cover.key) || `last:${hash}`;
  if (lastCover?.hash === hash && lastCover.key === key) return;
  const fileName = `last-cover-${hash}.img`;
  const dir = app.getPath('userData');
  try {
    fs.mkdirSync(dir, { recursive: true });
    // Content-addressed image file: writing it is safe even if the process is
    // killed before the small JSON pointer is updated.
    if (lastCover?.hash !== hash || !fs.existsSync(path.join(dir,fileName))) {
      fs.writeFileSync(path.join(dir, fileName), buffer);
    }
    fs.writeFileSync(
      lastCoverMetaPath(),
      JSON.stringify({
        hash,
        mime,
        key,
        file: fileName,
        bytes: buffer.length,
        savedAt: new Date().toISOString(),
      })
    );
    lastCover = { buffer, mime, hash, key };
    try {
      for (const name of fs.readdirSync(dir)) {
        if (/^last-cover-.*\.img$/i.test(name) && name !== fileName) {
          fs.unlinkSync(path.join(dir, name));
        }
      }
    } catch { /* old artwork cleanup is best-effort */ }
    log('last artwork saved', buffer.length, mime);
  } catch (err) {
    log('last artwork save failed', err.message);
  }
}

function rememberServiceCover() {
  const current = coverFromService();
  if (!current) return;
  const version = current.version || `raw:${current.mime || 'image/jpeg'}:${current.buffer.length}`;
  const identity = version + '|' + String(current.key || '');
  if (identity === lastPersistedServiceCoverVersion) return;
  lastPersistedServiceCoverVersion = identity;
  persistLastCover(current);
}

function effectiveCover() {
  const current = coverFromService();
  if (current) return current;
  // A backdrop may bridge a loading gap, but it is not artwork for the new
  // track. Its stored crop is not adopted or edited as that track's crop.
  if (lastCover && lastCover.buffer && lastCover.buffer.length) {
    return {
      buffer: lastCover.buffer,
      mime: lastCover.mime || 'image/jpeg',
      version: `last:${lastCover.hash}`,
      key: lastCover.key || `last:${lastCover.hash}`,
      fallback: true,
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Settings / window bounds
// ---------------------------------------------------------------------------
function statePath() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function loadWindowState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath(), 'utf8'));
    if (parsed && typeof parsed === 'object') {
      const b = parsed.bounds;
      if (
        b &&
        [b.x, b.y, b.width, b.height].every((n) => Number.isFinite(Number(n)))
      ) {
        windowState.bounds = {
          x: Math.round(Number(b.x)),
          y: Math.round(Number(b.y)),
          width: Math.round(Number(b.width)),
          height: Math.round(Number(b.height)),
        };
      }
      windowState.maximized = !!parsed.maximized;
      windowState.alwaysOnTop = !!parsed.alwaysOnTop;
      windowState.closeHintShown = !!parsed.closeHintShown;
      windowState.autoUpdate = parsed.autoUpdate !== false;
      windowState.lastUpdateCheck = Number.isSafeInteger(parsed.lastUpdateCheck) ? parsed.lastUpdateCheck : 0;
      windowState.backdrop = BACKDROP_PRESETS.has(parsed.backdrop) ? parsed.backdrop : 'soft';
      windowState.lyricLayout = LYRIC_LAYOUT_PRESETS.has(parsed.lyricLayout)
        ? parsed.lyricLayout
        : 'center';
      windowState.coverPans = coverPositions.normalizeCoverPositions(parsed.coverPans);
    }
  } catch {
    /* first run */
  }
}

function saveWindowState() {
  if (screenshotMode) return;
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (!mainWindow.isMinimized() && !mainWindow.isFullScreen()) {
        const b = mainWindow.getNormalBounds();
        windowState.bounds = {
          x: b.x,
          y: b.y,
          width: b.width,
          height: b.height,
        };
        windowState.maximized = mainWindow.isMaximized();
      }
    }
    fs.mkdirSync(path.dirname(statePath()), { recursive: true });
    fs.writeFileSync(statePath(), JSON.stringify(windowState, null, 2), 'utf8');
  } catch (err) {
    log('saveWindowState failed', err.message);
  }
}

function scheduleSaveState() {
  if (screenshotMode) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveWindowState();
  }, 450);
}

function intersectsEnough(a, b) {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width > 120 && height > 80;
}

function chooseBounds() {
  const { width: argWidth, height: argHeight } = parseSize(args['window-size'], {
    width: DEFAULT_WINDOW_WIDTH,
    height: DEFAULT_WINDOW_HEIGHT,
  });
  const displays = screen.getAllDisplays();
  const primary = screen.getPrimaryDisplay();
  const work = primary.workArea;

  let bounds = windowState.bounds;
  if (bounds) {
    const saved = { ...bounds };
    const visible = displays.some((d) => intersectsEnough(saved, d.workArea));
    if (!visible) bounds = null;
  }
  if (!bounds) {
    const width = Math.min(argWidth, Math.max(MIN_WINDOW_WIDTH, work.width - 48));
    const height = Math.min(argHeight, Math.max(MIN_WINDOW_HEIGHT, work.height - 48));
    bounds = {
      width,
      height,
      x: Math.round(work.x + (work.width - width) / 2),
      y: Math.round(work.y + (work.height - height) / 2),
    };
  } else if (args['window-size']) {
    // Screenshot/dev override: keep position if valid, use requested size.
    const size = parseSize(args['window-size'], null);
    if (size) bounds = { ...bounds, width: size.width, height: size.height };
  }

  // Never let a restored window be smaller than the app supports.
  bounds.width = Math.max(MIN_WINDOW_WIDTH, Math.min(6000, bounds.width));
  bounds.height = Math.max(MIN_WINDOW_HEIGHT, Math.min(4000, bounds.height));

  // And keep at least a useful strip on a real display.
  const display = screen.getDisplayMatching({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
  }) || primary;
  const wa = display.workArea;
  const x = Math.min(Math.max(bounds.x, wa.x - bounds.width + 140), wa.x + wa.width - 140);
  const y = Math.min(Math.max(bounds.y, wa.y), wa.y + wa.height - 90);
  return { ...bounds, x, y };
}

// ---------------------------------------------------------------------------
// Runtime resolution
// ---------------------------------------------------------------------------
function resolvePythonPath() {
  const appRoot = app.getAppPath();
  const candidates = [];
  if (args.python) candidates.push(String(args.python));
  if (process.env.LYRICWINDOW_PYTHON) candidates.push(process.env.LYRICWINDOW_PYTHON);
  // Bundled embeddable Python (portable build; also fine in source checkout).
  candidates.push(path.join(appRoot, 'runtime', 'python', 'python.exe'));
  candidates.push(path.join(process.resourcesPath || '', 'python', 'python.exe'));
  // Common system installations, so the source checkout still works before
  // the portable runtime is present.
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  for (const version of ['Python313', 'Python312', 'Python311', 'Python310']) {
    candidates.push(path.join(local, 'Programs', 'Python', version, 'python.exe'));
    candidates.push(path.join('C:\\', version, 'python.exe'));
    candidates.push(path.join('C:\\Program Files', version, 'python.exe'));
  }
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (path.isAbsolute(candidate) && fs.existsSync(candidate)) return candidate;
    } catch { /* next */ }
  }
  return 'python';
}

function assetPath(...parts) {
  return path.join(app.getAppPath(), 'assets', ...parts);
}

// ---------------------------------------------------------------------------
// Demo playback (for design verification and offline preview)
// ---------------------------------------------------------------------------
class DemoDriver extends EventEmitter {
  constructor() {
    super();
    this.coverBuffer = fs.readFileSync(assetPath('demo', 'cover.jpg'));
    const fixture = JSON.parse(fs.readFileSync(assetPath('demo', 'lyrics.json'), 'utf8'));
    this.lines = fixture.lines;
    this.totalMs = fixture.totalMs || 40000;
    this.title = fixture.title || '夜航';
    this.artist = fixture.artist || '浮词演示';
    this.album = fixture.album || 'Demo Sessions';
    this.demoState = String(args['demo-state'] || 'playing');
    let at = Number(args['demo-at']);
    if (!Number.isFinite(at)) at = 19200;
    this.atMs = Math.max(0, at);
    this.startedAt = Date.now();
    this.loop = this.demoState !== 'paused' && this.demoState !== 'idle';
    this.timer = null;
    this.lastLyrics = null;
    this.songKey = 'demo|夜航|浮词演示';
  }

  start() {
    const lyricsState = this.lyricsState();
    this.lastLyrics = lyricsState;
    this.emit('lyrics', lyricsState);
    this.emit('player', this.getPlayerState());
    this.timer = setInterval(() => this.emit('player', this.getPlayerState()), 250);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  lyricsState() {
    if (this.demoState === 'idle') {
      return { songKey: '', status: 'idle', lines: [], source: '', format: '', hasWordTiming: false, message: '' };
    }
    let local;
    try { local = localLyrics.load(this.getPlayerState()); }
    catch { log('local demo lyrics unavailable; using bundled example'); }
    if (local) return { ...local, songKey: this.songKey, status: 'ready', message: '' };
    if (this.demoState === 'loading') {
      return { songKey: this.songKey, status: 'loading', lines: [], source: '', format: '', hasWordTiming: false, message: '正在寻找歌词' };
    }
    if (this.demoState === 'none') {
      return { songKey: this.songKey, status: 'none', lines: [], source: '', format: '', hasWordTiming: false, message: '这首歌暂时没有同步歌词' };
    }
    if (this.demoState === 'error') {
      return { songKey: this.songKey, status: 'error', lines: [], source: '', format: '', hasWordTiming: false, message: '歌词获取失败，稍后会自动重试' };
    }
    return {
      songKey: this.songKey,
      status: 'ready',
      lines: this.lines,
      source: 'demo',
      format: 'lrc',
      hasWordTiming: false,
      message: '',
    };
  }

  refreshLyricsForCurrent(key) {
    if (!key || key !== this.getPlayerState().songKey) return false;
    this.lastLyrics = this.lyricsState();
    this.emit('lyrics', this.lastLyrics);
    return true;
  }

  getPosition() {
    if (this.demoState === 'paused' || this.demoState === 'idle') return this.atMs;
    let pos = this.atMs + (Date.now() - this.startedAt);
    if (this.loop) pos = pos % this.totalMs;
    return Math.min(this.totalMs, Math.max(0, pos));
  }

  getPlayerState() {
    if (this.demoState === 'idle') {
      return {
        songKey: '',
        title: '',
        artist: '',
        album: '',
        status: 'idle',
        connected: true,
        connectionError: '',
        positionMs: 0,
        durationMs: 0,
        coverVersion: '',
        hasCover: false,
        note: '打开酷狗音乐，播放一首歌',
        source: 'demo',
      };
    }
    const paused = this.demoState === 'paused';
    return {
      songKey: this.songKey,
      title: this.title,
      artist: this.artist,
      album: this.album,
      status: paused ? 'paused' : 'playing',
      connected: true,
      connectionError: '',
      positionMs: Math.round(this.getPosition()),
      durationMs: this.totalMs,
      coverVersion: 'demo:cover',
      hasCover: true,
      note: '',
      source: 'demo',
    };
  }

  getCover() {
    if (this.demoState === 'idle') return { buffer: null, mime: '', version: '', key: '' };
    return { buffer: this.coverBuffer, mime: 'image/jpeg', version: 'demo:cover', key: 'demo:cover' };
  }

  getLyricsState() {
    return this.lastLyrics || this.lyricsState();
  }
}

// ---------------------------------------------------------------------------
// Player wiring
// ---------------------------------------------------------------------------
function createService() {
  localLyrics = new LocalLyricsStore(path.join(app.getPath('userData'), 'local-lyrics'));
  songAlignment = new SongAlignmentStore(path.join(app.getPath('userData'), 'lyric-alignment'));
  const parent = () => mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() ? [mainWindow] : [];
  lyricActions = createLyricActions({
    store: localLyrics,
    player: () => service,
    pick: async () => {
      const result = await dialog.showOpenDialog(...parent(), {
        title: '为当前歌曲选择本地歌词', properties: ['openFile'],
        filters: [{ name: '同步歌词 (.lrc)', extensions: ['lrc'] }],
      });
      return result.canceled ? null : result.filePaths[0];
    },
    report: message => dialog.showMessageBox(...parent(), {
      type: 'info', title: '本曲歌词', message, buttons: ['知道了'],
    }),
  });
  if (demoMode) {
    const demo = new DemoDriver();
    service = demo;
    log('demo driver started', `state=${demo.demoState}`);
  } else {
    const pythonPath = resolvePythonPath();
    const bridgePath = path.join(app.getAppPath(), 'backend', 'smtc_bridge.py');
    const cacheDir = path.join(app.getPath('userData'), 'cache');
    log('starting player service', `python=${pythonPath}`, `bridge=${bridgePath}`);
    service = new PlayerService({
      pythonPath,
      bridgePath,
      cacheDir,
      localLyrics,
      iniPath: args.ini || undefined,
      log: (...parts) => log(...parts),
    });
  }

  service.on('player', (state) => {
    const previous = lastStateForBootstrap;
    const changed = previous?.songKey !== state.songKey || previous?.localLyricsKey !== state.localLyricsKey;
    if (changed && state.songKey && previous?.songKey === state.songKey &&
        previous.trackRevision === state.trackRevision) {
      try { songAlignment.refine(songAlignmentKey(previous), songAlignmentKey(state)); }
      catch { log('lyric alignment metadata left unchanged'); }
    }
    lastStateForBootstrap = state;
    if (changed) refreshTrayMenu();
    rememberServiceCover();
    if (rendererReady) sendPlayerState(state);
    updateTrayTooltip(state);
  });
  service.on('lyrics', (lyrics) => {
    const sourceChanged = activeLyrics?.source !== lyrics.source;
    activeLyrics = lyrics;
    if (sourceChanged) refreshTrayMenu();
    if (rendererReady) sendToRenderer('lyrics:state', lyrics);
  });
  service.start();
}

function coverFromService() {
  if (!service || typeof service.getCover !== 'function') return null;
  const cover = service.getCover();
  if (!cover || !cover.buffer || !cover.buffer.length) return null;
  return cover;
}

function enrichPlayerState(state, forceCover) {
  const out = { ...state, lyricAdvanceMs: songAlignment?.get(songAlignmentKey(state)) || 0 };
  const cover = effectiveCover();
  const version = cover && cover.version ? cover.version : '';
  out.hasCover = !!cover;
  out.coverVersion = version;
  out.coverKey = cover ? cover.key || version : '';
  out.coverIsFallback = !!(cover && cover.fallback);
  out.coverPan =
    out.coverKey && !screenshotMode
      ? coverPositions.getCoverPosition(windowState.coverPans, out.coverKey)
      : null;
  if (version) {
    if (forceCover || version !== lastSentCoverVersion) {
      out.coverDataUrl = `data:${cover.mime || 'image/jpeg'};base64,${cover.buffer.toString('base64')}`;
      lastSentCoverVersion = version;
    }
  } else if (forceCover || lastSentCoverVersion) {
    out.coverDataUrl = null;
    lastSentCoverVersion = '';
  }
  return out;
}

function sendToRenderer(channel, payload) {
  if (!rendererReady || !mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.webContents.send(channel, payload);
  } catch (err) {
    log('sendToRenderer failed', err.message);
  }
}

function sendPlayerState(state) {
  sendToRenderer('player:state', enrichPlayerState(state, false));
}

function playbackSnapshot(forceCover = false) {
  return {
    player: service ? enrichPlayerState(service.getPlayerState(), forceCover) : null,
    lyrics: activeLyrics || (service && service.getLyricsState ? service.getLyricsState() : null),
  };
}

function sendPlaybackSnapshot() {
  if (service && rendererReady) sendToRenderer('app:playback-snapshot', playbackSnapshot());
}

function updateTrayTooltip(state) {
  if (!tray) return;
  let tip = '浮词';
  if (state && state.title) {
    tip = `浮词 · ${state.title}${state.artist ? ' — ' + state.artist : ''}`;
  } else if (state && state.status === 'idle') {
    tip = '浮词 · 等待播放';
  }
  tip = tip.slice(0, 120);
  if (tip !== lastTooltip) {
    lastTooltip = tip;
    try { tray.setToolTip(tip); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// Window state
// ---------------------------------------------------------------------------
function windowStatePayload() {
  return {
    maximized: !!(mainWindow && !mainWindow.isDestroyed() && mainWindow.isMaximized()),
    fullscreen: !!(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFullScreen()),
  };
}

function sendWindowState() {
  if (!rendererReady) return;
  sendToRenderer('window:state', windowStatePayload());
}

function toggleFullScreen() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isFullScreen()) {
    mainWindow.setFullScreen(false);
    return;
  }
  // Capture the current windowed state before fullscreen can replace it.
  saveWindowState();
  mainWindow.setFullScreen(true);
}

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------
function createWindow() {
  const bounds = chooseBounds();
  windowState.bounds = { ...bounds };

  mainWindow = new BrowserWindow({
    ...bounds,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    show: false,
    title: APP_NAME,
    backgroundColor: FALLBACK_BG,
    autoHideMenuBar: true,
    icon: assetPath('icon.ico'),
    frame: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#00000000',
      symbolColor: '#f7f2e7',
      height: 36,
    },
    webPreferences: {
      preload: path.join(app.getAppPath(), 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      spellcheck: false,
      devTools: debugMode,
    },
  });

  mainWindow.setMenuBarVisibility(false);
  mainWindow.setAlwaysOnTop(!!windowState.alwaysOnTop);
  if (typeof mainWindow.webContents.setBackgroundThrottling === 'function') {
    mainWindow.webContents.setBackgroundThrottling(false);
  }

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) event.preventDefault();
  });
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.isAutoRepeat || input.isComposing) return;
    if (input.control || input.alt || input.meta || input.shift) return;
    if (input.key !== 'Enter' && input.code !== 'Enter' && input.code !== 'NumpadEnter') return;
    event.preventDefault();
    toggleFullScreen();
  });
  mainWindow.webContents.on('did-finish-load', () => {
    rendererReady = true;
    log('renderer loaded');
  });
  mainWindow.webContents.on('did-start-loading', () => {
    rendererReady = false;
  });
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    rendererReady = false;
    log('renderer gone', details && details.reason);
    if (!isQuitting && mainWindow && !mainWindow.isDestroyed()) {
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.reload();
      }, 800);
    }
  });
  mainWindow.webContents.on('console-message', (event, level, message) => {
    const msg = message || (event && event.message) || '';
    const lvl = level != null ? level : event && event.level;
    if (debugMode || lvl === 3 || lvl === 'error') log('[renderer]', String(msg).slice(0, 1500));
  });

  mainWindow.loadFile(path.join(app.getAppPath(), 'src', 'index.html'));

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    if (windowState.maximized || args.maximize) {
      mainWindow.maximize();
    }
    if (screenshotMode) scheduleScreenshot();
    sendWindowState();
  });

  mainWindow.on('move', scheduleSaveState);
  mainWindow.on('resize', scheduleSaveState);
  mainWindow.on('maximize', () => {
    scheduleSaveState();
    sendWindowState();
  });
  mainWindow.on('unmaximize', () => {
    scheduleSaveState();
    sendWindowState();
  });
  mainWindow.on('enter-full-screen', sendWindowState);
  mainWindow.on('leave-full-screen', sendWindowState);
  mainWindow.on('show', () => {
    refreshTrayMenu();
    sendWindowState();
    sendPlaybackSnapshot();
  });
  mainWindow.on('hide', refreshTrayMenu);
  mainWindow.on('focus', () => {
    // Desktop visibility events are not guaranteed while background
    // throttling is disabled. On return, send position and lyrics together.
    sendPlaybackSnapshot();
  });

  mainWindow.on('close', (event) => {
    if (screenshotMode) {
      saveWindowState();
      return;
    }
    if (!isQuitting && tray) {
      event.preventDefault();
      saveWindowState();
      mainWindow.hide();
      maybeShowCloseHint();
      refreshTrayMenu();
      return;
    }
    saveWindowState();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    rendererReady = false;
  });

  mainWindow.on('minimize', () => {
    refreshTrayMenu();
  });
  mainWindow.on('restore', () => {
    refreshTrayMenu();
    sendWindowState();
    sendPlaybackSnapshot();
  });
}

function scheduleScreenshot() {
  if (!screenshotMode) return;
  const delay = Math.max(
    500,
    Number(args['screenshot-delay']) || 4200
  );
  if (screenshotTimer) clearTimeout(screenshotTimer);
  screenshotTimer = setTimeout(async () => {
    screenshotTimer = null;
    try {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      const image = await mainWindow.webContents.capturePage();
      const png = image.toPNG();
      const target = path.resolve(String(args.screenshot));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, png);
      log('screenshot written', target, `${png.length} bytes`);
      isQuitting = true;
      setTimeout(() => app.quit(), 80);
    } catch (err) {
      log('screenshot failed', err.message);
      isQuitting = true;
      app.quit();
    }
  }, delay);
}

function showWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  refreshTrayMenu();
}

function hideWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.hide();
  refreshTrayMenu();
}

function setAlwaysOnTop(flag) {
  windowState.alwaysOnTop = !!flag;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setAlwaysOnTop(windowState.alwaysOnTop);
  }
  saveWindowState();
  refreshTrayMenu();
}

function settingsPayload() {
  return {
    backdrop: windowState.backdrop,
    lyricLayout: windowState.lyricLayout,
  };
}

function setBackdrop(preset) {
  if (!BACKDROP_PRESETS.has(preset)) return;
  if (windowState.backdrop === preset) return;
  windowState.backdrop = preset;
  saveWindowState();
  sendToRenderer('settings:state', settingsPayload());
  refreshTrayMenu();
}

function setLyricLayout(layout) {
  if (!LYRIC_LAYOUT_PRESETS.has(layout)) return;
  if (windowState.lyricLayout === layout) return;
  windowState.lyricLayout = layout;
  saveWindowState();
  sendToRenderer('settings:state', settingsPayload());
  refreshTrayMenu();
}

function toggleLyricLayout() {
  setLyricLayout(windowState.lyricLayout === 'center' ? 'edge' : 'center');
}

function quitApp() {
  isQuitting = true;
  saveWindowState();
  app.quit();
}

// ---------------------------------------------------------------------------
// Tray
// ---------------------------------------------------------------------------
function songAlignmentKey(track) {
  return track?.localLyricsKey || track?.songKey || '';
}

function currentMenuTrack(openedFor) {
  const current = service?.getPlayerState();
  if (!openedFor?.songKey || openedFor.songKey !== current?.songKey ||
      openedFor.trackRevision !== current.trackRevision) return null;
  return current;
}

function adjustSongAlignment(openedFor, delta) {
  const now = currentMenuTrack(openedFor);
  if (!now || !songAlignment) return;
  const key = songAlignmentKey(now);
  try {
    songAlignment.set(key, delta === null ? 0 : songAlignment.get(key) + delta);
    sendPlaybackSnapshot();
    refreshTrayMenu();
  } catch {
    dialog.showMessageBox({
      type:'info',title:'对齐时间',message:'没有保存这首歌的对齐设置。请稍后重试。',buttons:['知道了'],
    }).catch(() => {});
  }
}

function buildTrayMenu() {
  const track = service?.getPlayerState();
  const songKey = track?.songKey || '';
  const advance = songAlignment?.get(songAlignmentKey(track)) || 0;
  const visible = !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized();
  const visibilityAction = visible ? {label:'隐藏到托盘', click:hideWindow} : {label:'显示浮词', click:showWindow};
  return Menu.buildFromTemplate([
    ...(tray ? [visibilityAction, {type:'separator'}] : []),
    { label:'窗口置顶', type:'checkbox', checked:!!windowState.alwaysOnTop,
      click:(item) => setAlwaysOnTop(item.checked) },
    {
      label: '封面清晰度',
      submenu: [['清晰','sharp'],['柔和','soft'],['朦胧','hazy']].map(([label, level]) => ({
        label, type:'radio', checked:windowState.backdrop === level, click:() => setBackdrop(level),
      })),
    },
    {
      label: '歌词布局',
      submenu: [['集中','center'],['四周','edge']].map(([label, layout]) => ({
        label, type:'radio', checked:windowState.lyricLayout === layout, click:() => setLyricLayout(layout),
      })),
    },
    ...(songKey ? [{ type:'separator' }, {
      label: '本曲歌词',
      submenu: [
        { label: '使用本地 LRC…', click: () => lyricActions.choose(songKey).finally(refreshTrayMenu) },
        ...(localLyrics?.has(track.localLyricsKey || songKey)
          ? [{ label:'恢复自动匹配', click:() => lyricActions.restore(songKey).finally(refreshTrayMenu) }] : []),
        {
          label:alignmentLabel(advance),
          submenu:[
            {label:'歌词提前 0.1 秒', enabled:advance < LIMIT_MS, click:()=>adjustSongAlignment(track, STEP_MS)},
            {label:'歌词延后 0.1 秒', enabled:advance > -LIMIT_MS, click:()=>adjustSongAlignment(track,-STEP_MS)},
            ...(advance !== 0 ? [{label:'恢复原时间', click:()=>adjustSongAlignment(track, null)}] : []),
          ],
        },
      ],
    }] : []),
    { type:'separator' },
    ...(releaseUpdater ? [releaseUpdater.item()] : []),
    { label: '退出浮词', click: () => quitApp() },
  ]);
}

function refreshTrayMenu() {
  if (!tray) return;
  try {
    tray.setContextMenu(buildTrayMenu());
  } catch { /* ignore */ }
}

function createTray() {
  if (screenshotMode) return;
  try {
    const icon = nativeImage.createFromPath(assetPath('tray.png'));
    tray = new Tray(icon);
    tray.setToolTip('浮词');
    tray.on('click', () => showWindow());
    refreshTrayMenu();
  } catch (err) {
    log('tray creation failed', err.message);
    tray = null;
  }
}

function maybeShowCloseHint() {
  if (!tray || windowState.closeHintShown) return;
  windowState.closeHintShown = true;
  saveWindowState();
  try {
    tray.displayBalloon({
      title: '浮词仍在运行',
      content: '右键点击任务栏托盘里的“词”图标，可以选择退出。',
      iconType: 'info',
      noSound: true,
    });
  } catch { /* balloontips are best-effort */ }
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------
ipcMain.handle('app:get-state', (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    return { player: null, lyrics: null };
  }
  return {
    ...playbackSnapshot(true),
    settings: settingsPayload(),
    window: windowStatePayload(),
  };
});

ipcMain.on('window:show-menu', (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return;
  try {
    buildTrayMenu().popup({ window: mainWindow });
  } catch { /* ignore */ }
});

ipcMain.on('layout:toggle', (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return;
  toggleLyricLayout();
});

ipcMain.on('cover-pan:set', (event, payload) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return;
  if (!payload || typeof payload !== 'object') return;
  const stored = coverPositions.rememberCoverPosition(
    windowState.coverPans,
    payload.key,
    payload.x,
    payload.y
  );
  if (!stored) return;
  if (!screenshotMode) scheduleSaveState();
});

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------
app.on('before-quit', () => {
  releaseUpdater?.dispose();
  isQuitting = true;
  if (saveTimer) clearTimeout(saveTimer);
  if (screenshotTimer) clearTimeout(screenshotTimer);
  saveWindowState();
  if (service) {
    try { service.stop(); } catch { /* ignore */ }
    service = null;
  }
  if (tray) {
    try { tray.destroy(); } catch { /* ignore */ }
    tray = null;
  }
});

app.on('window-all-closed', () => {
  if (!tray) app.quit();
});

app.on('activate', () => {
  if (mainWindow) showWindow();
});

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  log('user data:', dataDirInfo.path, dataDirInfo.fallback ? '(portable fallback)' : '');
  loadWindowState();
  loadLastCover();
  if (args.backdrop && BACKDROP_PRESETS.has(String(args.backdrop))) {
    windowState.backdrop = String(args.backdrop);
  }
  if (args.layout && LYRIC_LAYOUT_PRESETS.has(String(args.layout))) {
    windowState.lyricLayout = String(args.layout);
  }
  createService();
  createWindow();
  try {
    releaseUpdater=require('./backend/update-menu').attachUpdater({
      electron:require('electron'),refresh:refreshTrayMenu,quit:quitApp,
      disabledForRun:screenshotMode || demoMode,
      prefs:{enabled:windowState.autoUpdate,lastChecked:windowState.lastUpdateCheck},
      save:(enabled,lastChecked)=>{windowState.autoUpdate=enabled; windowState.lastUpdateCheck=lastChecked; saveWindowState();},
      notify:version=>{try {tray?.displayBalloon({title:'浮词 '+version+' 已就绪',content:'托盘右键 → 更新已就绪。安装前浮词会继续播放。',noSound:true});} catch {}},
    });
  } catch(err) { log('update service unavailable',err.message); }
  createTray();

  if (mainWindow && mainWindow.webContents && debugMode) {
    mainWindow.webContents.on('did-finish-load', () => log('renderer ready for screenshot/debug'));
  }
}).catch((err) => {
  log('startup failed', err);
  app.exit(1);
});

process.on('uncaughtException', (err) => {
  log('uncaughtException', err);
});

process.on('unhandledRejection', (reason) => {
  log('unhandledRejection', reason instanceof Error ? reason.stack || reason.message : String(reason));
});
