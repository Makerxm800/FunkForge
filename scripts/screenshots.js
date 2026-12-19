'use strict';
/**
 * Capture real demo screenshots of the actual UI (Electron capturePage).
 * Usage: HOME=/tmp/ff-shots xvfb-run -a npx electron scripts/screenshots.js
 * Live GameBanana data is used for Discover/Tools/detail.
 */
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow } = require('electron');
const { startServer } = require('../electron/server');

const OUT = path.join(__dirname, '..', 'docs', 'screenshots');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(win, expr, tries = 60) {
  for (let i = 0; i < tries; i += 1) {
    if (await win.webContents.executeJavaScript(expr)) return true;
    await wait(500);
  }
  console.log('waitFor timed out:', expr);
  return false;
}

async function shot(win, name) {
  await wait(900);
  const img = await win.webContents.capturePage();
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, name), img.toPNG());
  console.log('wrote', name, img.getSize());
}

app.whenReady().then(async () => {
  const { url } = await startServer({
    rendererDir: path.join(__dirname, '..', 'renderer'),
    host: '127.0.0.1', port: 0,
  });
  const win = new BrowserWindow({
    width: 1280, height: 840, show: true, // visible under xvfb so entrance animations actually run
    webPreferences: {
      preload: path.join(__dirname, '..', 'electron', 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  await win.loadURL(url);
  // Wait for live Discover cards + images.
  for (let i = 0; i < 40; i += 1) {
    const n = await win.webContents.executeJavaScript(
      "document.querySelectorAll('#grid .card').length");
    if (n >= 8) break;
    await wait(500);
  }
  // Wait until card previews have actually loaded (fallback initials show
  // meanwhile), so the demo shot never has blank dark boxes.
  await waitFor(win, "document.querySelectorAll('#grid .card-img.loaded').length >= 6");
  await wait(1200);
  await shot(win, 'discover.png');

  await win.webContents.executeJavaScript(
    "document.querySelector('[data-view=\"tools\"]').click()");
  await waitFor(win, "document.querySelector('#grid').innerText.includes('FPS Plus') && document.querySelectorAll('#grid .card-img.loaded').length >= 4");
  await wait(1200);
  await shot(win, 'tools.png');

  await win.webContents.executeJavaScript(
    "document.querySelector('[data-view=\"discover\"]').click()");
  await waitFor(win, "document.querySelectorAll('#grid .card-img.loaded').length >= 6");
  await win.webContents.executeJavaScript(
    "document.querySelector('#grid .card').click()");
  await waitFor(win, "!document.querySelector('#modal').hidden && document.querySelector('#modalTitle').textContent.length > 3 && document.querySelector('#modalDesc').textContent.length > 40");
  await wait(2500);
  await shot(win, 'detail.png');
  await win.webContents.executeJavaScript("document.querySelector('#modalClose').click()");
  await wait(500);

  await win.webContents.executeJavaScript(
    "document.querySelector('[data-view=\"installed\"]').click()");
  await waitFor(win, "document.querySelectorAll('#grid .card').length >= 1");
  await wait(1500);
  console.log('installed debug', await win.webContents.executeJavaScript(
    "JSON.stringify({active:[...document.querySelectorAll('.nav-item')].map(b=>[b.dataset.view,b.className]),cards:document.querySelectorAll('#grid .card').length,grid:document.querySelector('#grid').innerHTML.slice(0,300)})"));
  await shot(win, 'installed.png');

  await win.webContents.executeJavaScript(
    "document.querySelector('#settingsBtn').click()");
  await wait(1200);
  await shot(win, 'settings.png');

  app.quit();
}).catch((err) => { console.error(err); app.exit(1); });
