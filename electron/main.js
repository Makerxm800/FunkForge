'use strict';
/**
 * Electron main process.
 *
 * Starts the local backend (electron/server.js), then points a BrowserWindow
 * at it. Because the renderer is loaded over HTTP from our own server, the UI
 * is byte-for-byte the same in the packaged app and in a plain browser —
 * which is what makes the browser preview a faithful one.
 */

const path = require('path');
const fs = require('fs');
const {
  app, BrowserWindow, ipcMain, dialog, shell, Notification, nativeImage,
} = require('electron');
const { autoUpdater } = require('electron-updater');
const LOCAL_RELEASE_NOTES = require('./release-notes.json');

const { startServer, dataDir } = require('./server');

const isMac = process.platform === 'darwin';
const APP_NAME = 'FunkForge (Beta)';

let mainWindow = null;
let serverInfo = null;
let updateStatus = { phase: 'idle' };
let latestUpdateInfo = null;

const RELEASES_URL = 'https://github.com/Makerxm800/FunkForge/releases/latest';

function iconFile() {
  // electron-builder picks build/icon.* per platform; at runtime we just need
  // one embeddable image for the window/dock.
  const candidates = ['icon.png', path.join('..', 'assets', 'logo_1024.png')];
  for (const c of candidates) {
    try {
      const p = path.isAbsolute(c) ? c : path.join(__dirname, c);
      const img = nativeImage.createFromPath(p);
      if (!img.isEmpty()) return img;
    } catch (_) { /* try next */ }
  }
  return undefined;
}

async function createWindow() {
  const { url } = serverInfo;

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 940,
    minHeight: 620,
    show: false,
    backgroundColor: '#0b0c12',
    icon: iconFile(),
    title: APP_NAME,
    // Frameless on Windows/Linux with our own titlebar; on macOS we keep the
    // native traffic lights via a hidden titlebar so it still feels native.
    frame: false,
    titleBarStyle: isMac ? 'hidden' : undefined,
    titleBarOverlay: isMac
      ? { color: '#0b0c12', symbolColor: '#eceef4', height: 52 }
      : undefined,
    trafficLightPosition: isMac ? { x: 18, y: 18 } : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, // renderer never gets raw Node
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
    },
  });

  mainWindow.loadURL(url);

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    if (!app.isPackaged) mainWindow.webContents.openDevTools({ mode: 'detach' });
  });

  mainWindow.on('closed', () => { mainWindow = null; });

  // Keep in-app links in the user's real browser.
  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:/i.test(target)) { shell.openExternal(target); return { action: 'deny' }; }
    return { action: 'allow' };
  });
}

/* ------------------------------------------------------------------ IPC glue */

function send(win, channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

/* --------------------------------------------------------------- app updates */
function canInstallUpdates() {
  if (!app.isPackaged) return false;
  // electron-updater can safely replace NSIS installs and AppImages. Portable
  // EXEs, macOS builds (unsigned), and deb installs use a manual download link.
  if (process.platform === 'win32') return !process.env.PORTABLE_EXECUTABLE_DIR;
  if (process.platform === 'linux') return Boolean(process.env.APPIMAGE);
  return false;
}

function releaseNotesText(value) {
  const note = Array.isArray(value)
    ? value.map((part) => part?.note ? `${part.version || ''}\n${part.note}`.trim() : '').filter(Boolean).join('\n\n')
    : String(value || '');
  return note.trim().slice(0, 18000);
}

function setUpdateStatus(phase, info = latestUpdateInfo, extra = {}) {
  latestUpdateInfo = info || latestUpdateInfo;
  updateStatus = {
    phase,
    currentVersion: app.getVersion(),
    version: info?.version || null,
    releaseName: info?.releaseName || null,
    releaseNotes: releaseNotesText(info?.releaseNotes),
    releaseDate: info?.releaseDate || null,
    canInstall: canInstallUpdates(),
    releaseUrl: RELEASES_URL,
    ...extra,
  };
  send(mainWindow, 'update:status', updateStatus);
}

function updateStateFile() {
  return path.join(app.getPath('userData'), 'update-state.json');
}

function readUpdateState() {
  try { return JSON.parse(fs.readFileSync(updateStateFile(), 'utf8')); } catch (_) { return {}; }
}

function writeUpdateState(value) {
  const file = updateStateFile();
  const temp = `${file}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(temp, JSON.stringify(value, null, 2));
  fs.renameSync(temp, file);
}

function seedLegacyInstallVersion() {
  try {
    const state = readUpdateState();
    if (state.lastRunVersion) return;

    // v2.0.1 and earlier did not have update-state.json. Detect their existing
    // app data before startServer creates cache directories on a fresh install.
    const userData = app.getPath('userData');
    const legacyDataExists = ['config.json', 'history.json', path.join('cache', 'images')]
      .some((name) => fs.existsSync(path.join(userData, name)));
    if (!legacyDataExists) return;

    state.lastRunVersion = '2.0.1';
    writeUpdateState(state);
  } catch (error) {
    console.warn('[FunkForge] unable to record legacy install version:', error.message);
  }
}

function rememberDownloadedRelease(info) {
  const state = readUpdateState();
  state.pending = {
    previousVersion: app.getVersion(),
    version: String(info?.version || ''),
    releaseName: info?.releaseName || null,
    releaseNotes: releaseNotesText(info?.releaseNotes),
    releaseDate: info?.releaseDate || null,
  };
  writeUpdateState(state);
}

function takeInstalledUpdateNotes() {
  const state = readUpdateState();
  const currentVersion = app.getVersion();
  const previousVersion = state.lastRunVersion || null;
  let result = null;

  if (state.pending?.version === currentVersion) {
    result = {
      ...state.pending,
      releaseNotes: state.pending.releaseNotes || LOCAL_RELEASE_NOTES[currentVersion] || '',
    };
    state.pending = null;
  } else if (previousVersion && previousVersion !== currentVersion) {
    result = {
      previousVersion,
      version: currentVersion,
      releaseName: null,
      releaseNotes: LOCAL_RELEASE_NOTES[currentVersion] || '',
      releaseDate: null,
    };
    // A manual installer update may leave an older staged update record behind.
    state.pending = null;
  }

  state.lastRunVersion = currentVersion;
  writeUpdateState(state);
  return result;
}

function configureUpdater() {
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.autoRunAppAfterInstall = true;
  autoUpdater.allowPrerelease = false;
  autoUpdater.fullChangelog = false;

  autoUpdater.on('checking-for-update', () => setUpdateStatus('checking'));
  autoUpdater.on('update-available', (info) => {
    latestUpdateInfo = info;
    setUpdateStatus('available', info);
  });
  autoUpdater.on('update-not-available', (info) => setUpdateStatus('current', info));
  autoUpdater.on('download-progress', (progress) => {
    setUpdateStatus('downloading', latestUpdateInfo, {
      percent: Math.max(0, Math.min(100, Number(progress?.percent) || 0)),
      transferred: Number(progress?.transferred) || 0,
      total: Number(progress?.total) || 0,
    });
  });
  autoUpdater.on('update-downloaded', (info) => {
    latestUpdateInfo = info;
    rememberDownloadedRelease(info);
    setUpdateStatus('downloaded', info);
  });
  autoUpdater.on('error', (error) => {
    setUpdateStatus('error', latestUpdateInfo, {
      message: String(error?.message || 'Update check failed').slice(0, 360),
    });
  });
}

async function checkForUpdates() {
  if (!app.isPackaged) {
    setUpdateStatus('unsupported', null, { message: 'Updates are available in the installed desktop app.' });
    return { ok: false, unsupported: true };
  }
  try {
    const result = await autoUpdater.checkForUpdates();
    if (result && !result.isUpdateAvailable) setUpdateStatus('current', result.updateInfo);
    return { ok: true, updateAvailable: Boolean(result?.isUpdateAvailable) };
  } catch (error) {
    setUpdateStatus('error', latestUpdateInfo, { message: String(error?.message || error).slice(0, 360) });
    return { ok: false, error: String(error?.message || error) };
  }
}

function registerIpc() {
  ipcMain.handle('app:info', () => ({
    name: APP_NAME,
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    electron: process.versions.electron,
    node: process.versions.node,
    chrome: process.versions.chrome,
    isMaximized: !!(mainWindow && mainWindow.isMaximized()),
    dataDir: dataDir(),
  }));

  ipcMain.on('window:minimize', () => mainWindow && mainWindow.minimize());
  ipcMain.on('window:close', () => mainWindow && mainWindow.close());
  ipcMain.on('window:maximize', () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
    send(mainWindow, 'window:maximized', mainWindow.isMaximized());
  });
  ipcMain.handle('window:isMaximized', () => !!(mainWindow && mainWindow.isMaximized()));

  /** Real native folder picker — this is the "Browse" button. */
  ipcMain.handle('dialog:pickFolder', async (_e, opts = {}) => {
    if (!mainWindow) return null;
    const res = await dialog.showOpenDialog(mainWindow, {
      properties: ['openDirectory', 'createDirectory'],
      title: opts.title || 'Choose your mods folder',
      defaultPath: opts.defaultPath || undefined,
      buttonLabel: opts.buttonLabel || 'Use this folder',
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });

  /** Real native file picker (used for the game executable). */
  ipcMain.handle('dialog:pickFile', async (_e, opts = {}) => {
    if (!mainWindow) return null;
    const res = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile'],
      title: opts.title || 'Select the game executable',
      filters: opts.filters || [{ name: 'Executables', extensions: ['exe', 'app', 'sh', 'bin'] }],
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('shell:openPath', async (_e, target) => {
    if (!target) return { ok: false };
    const err = await shell.openPath(target);
    return { ok: !err, error: err || null };
  });

  ipcMain.handle('app:notify', (_e, { title, body } = {}) => {
    if (!Notification.isSupported()) return false;
    new Notification({ title: title || APP_NAME, body: body || '' }).show();
    return true;
  });

  ipcMain.handle('update:status', () => updateStatus);
  ipcMain.handle('update:check', () => checkForUpdates());
  ipcMain.handle('update:takeNotes', () => takeInstalledUpdateNotes());
  ipcMain.handle('update:download', async () => {
    if (!canInstallUpdates()) return { ok: false, manual: true, releaseUrl: RELEASES_URL };
    if (updateStatus.phase !== 'available') return { ok: false, error: 'No update is ready to download.' };
    try {
      await autoUpdater.downloadUpdate();
      return { ok: true };
    } catch (error) {
      setUpdateStatus('error', latestUpdateInfo, { message: String(error?.message || error).slice(0, 360) });
      return { ok: false, error: String(error?.message || error) };
    }
  });
  ipcMain.handle('update:install', () => {
    if (updateStatus.phase !== 'downloaded' || !canInstallUpdates()) return false;
    autoUpdater.quitAndInstall(false, true);
    return true;
  });

  ipcMain.handle('app:openExternal', async (_e, target) => {
    if (!/^https?:/i.test(target || '')) return false;
    await shell.openExternal(target);
    return true;
  });
}

/* ------------------------------------------------------------------ lifecycle */

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    if (isMac) app.dock.setIcon(iconFile());
    seedLegacyInstallVersion();
    serverInfo = await startServer({
      rendererDir: path.join(__dirname, '..', 'renderer'),
      host: '127.0.0.1',
      port: 0, // let the OS pick a free port
    });
    console.log(`[FunkForge] backend on ${serverInfo.url}`);
    configureUpdater();
    registerIpc();
    await createWindow();

    // Startup update checks run quietly; if a release exists the renderer will
    // show an update pop-up, and the user always chooses whether to download.
    if (app.isPackaged) setTimeout(() => checkForUpdates(), 3200);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  const stopServer = () => {
    if (!serverInfo?.server) return;
    try { serverInfo.server.close(); } catch (_) { /* ignore */ }
    serverInfo = null;
  };

  app.on('window-all-closed', () => {
    // Keep the loopback backend alive on macOS so reopening the dock icon works.
    if (!isMac) { stopServer(); app.quit(); }
  });
  app.on('before-quit', stopServer);
}
