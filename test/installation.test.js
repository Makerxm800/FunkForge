'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

// Isolate all app config, history and cache writes from the developer's home.
const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'funkforge-install-test-'));
process.env.HOME = testHome;
process.env.USERPROFILE = testHome;
const { downloadInstall, safeArchiveEntryPath, startServer, normalize } = require('../electron/server');

const ZIP_FIXTURE = Buffer.from(
  'UEsDBBQAAAAIAFwkhF1r5QmMGwAAABsAAAAXAAAARk5GIER1c3R0YWxlL1JFQURNRS50eHQLycgsVgCiRIXi/NKi5FSF3PwUhYLE5Gw9LgBQSwMEFAAAAAgAXCSEXU3I+04WAAAAFAAAAB0AAABGTkYgRHVzdHRhbGUvYXNzZXRzL2RhdGEuanNvbqtWKs7PS1eyUnIpLS4pScxJVarlAgBQSwECFAMUAAAACABcJIRda+UJjBsAAAAbAAAAFwAAAAAAAAAAAAAAgAEAAAAARk5GIER1c3R0YWxlL1JFQURNRS50eHRQSwECFAMUAAAACABcJIRdTcj7ThYAAAAUAAAAHQAAAAAAAAAAAAAAgAFQAAAARk5GIER1c3R0YWxlL2Fzc2V0cy9kYXRhLmpzb25QSwUGAAAAAAIAAgCQAAAAoQAAAAAA',
  'base64',
);

function stubHttpsResponse(body, headers = {}) {
  const originalGet = https.get;
  https.get = (_url, _options, callback) => {
    const req = new EventEmitter();
    req.setTimeout = () => req;
    req.destroy = (error) => { if (error) req.emit('error', error); };
    process.nextTick(() => {
      const response = new PassThrough();
      response.statusCode = 200;
      response.headers = { ...headers };
      callback(response);
      response.end(body);
    });
    return req;
  };
  return () => { https.get = originalGet; };
}

function stubHttpsSequence(responses) {
  const originalGet = https.get;
  const requestedUrls = [];
  let index = 0;
  https.get = (url, _options, callback) => {
    requestedUrls.push(String(url));
    const spec = responses[index++];
    if (!spec) throw new Error('unexpected HTTPS request');
    const req = new EventEmitter();
    req.setTimeout = () => req;
    req.destroy = (error) => { if (error) req.emit('error', error); };
    process.nextTick(() => {
      const response = new PassThrough();
      response.statusCode = spec.statusCode || 200;
      response.headers = { ...(spec.headers || {}) };
      callback(response);
      response.end(spec.body || Buffer.alloc(0));
    });
    return req;
  };
  return { requestedUrls, restore: () => { https.get = originalGet; } };
}

async function withModsFolder(fn) {
  const mods = await fsp.mkdtemp(path.join(os.tmpdir(), 'funkforge-mods-'));
  const { saveConfig } = require('../electron/server');
  saveConfig({ modsFolder: mods });
  try { await fn(mods); } finally { await fsp.rm(mods, { recursive: true, force: true }); }
}

test('normalizes only real GameBanana stats and keeps explicit zero counts', () => {
  const item = normalize({
    _idRow: 42,
    _sModelName: 'Mod',
    _sName: 'FNF Mod',
    _aSubmitter: { _sName: 'Banbuds' },
    _nDownloadCount: 0,
    _nLikeCount: 3200,
    _nViewCount: 18000,
    _nCommentCount: 12,
    _tsDateAdded: 1615896000,
  });
  assert.equal(item.author, 'Banbuds');
  assert.equal(item.downloads, 0);
  assert.equal(item.likes, 3200);
  assert.equal(item.views, 18000);
  assert.equal(item.comments, 12);
  assert.equal(item.added, 1615896000);
  assert.equal(item.modified, item.added);
  assert.equal(item.favorites, null);
  assert.equal(item.subscribers, null);
  assert.equal(item.url, 'https://gamebanana.com/mods/42');
});

test('rejects a GameBanana HTML response instead of installing it as a tiny mod', async () => {
  await withModsFolder(async (mods) => {
    const restore = stubHttpsResponse(
      Buffer.from('<!doctype html><html><body>Download temporarily unavailable</body></html>'),
      { 'content-type': 'text/html; charset=utf-8' },
    );
    try {
      await assert.rejects(
        downloadInstall({ name: 'Broken Mod', url: 'https://gamebanana.com/dl/123', fileName: 'Broken Mod.zip' }),
        /returned a web page instead of/,
      );
    } finally { restore(); }
    assert.deepEqual(await fsp.readdir(mods), []);
  });
});

test('follows HTTPS GameBanana redirects before streaming the listed ZIP file', async () => {
  await withModsFolder(async () => {
    const mock = stubHttpsSequence([
      { statusCode: 302, headers: { location: 'https://files.gamebanana.com/dl/mod-456.zip' } },
      {
        headers: {
          'content-type': 'application/zip',
          'content-disposition': 'attachment; filename="redirected-mod.zip"',
        },
        body: ZIP_FIXTURE,
      },
    ]);
    try {
      const result = await downloadInstall({
        name: 'Redirected Mod',
        url: 'https://gamebanana.com/dl/456',
        fileName: 'fallback.zip',
      });
      assert.equal(result.downloadName, 'redirected-mod.zip');
      assert.equal(mock.requestedUrls.length, 2);
      assert.match(mock.requestedUrls[0], /^https:\/\/gamebanana\.com\//);
      assert.match(mock.requestedUrls[1], /^https:\/\/files\.gamebanana\.com\//);
    } finally { mock.restore(); }
  });
});

test('rejects a redirect from GameBanana to an insecure HTTP download', async () => {
  await withModsFolder(async (mods) => {
    const mock = stubHttpsSequence([
      { statusCode: 302, headers: { location: 'http://files.gamebanana.com/mod.zip' } },
    ]);
    try {
      await assert.rejects(
        downloadInstall({ name: 'Insecure Mod', url: 'https://gamebanana.com/dl/456' }),
        /non-secure download URL/,
      );
    } finally { mock.restore(); }
    assert.deepEqual(await fsp.readdir(mods), []);
  });
});

test('extracts the original ZIP into a clean mod folder and keeps its source filename', async () => {
  await withModsFolder(async (mods) => {
    const restore = stubHttpsResponse(ZIP_FIXTURE, {
      'content-type': 'application/zip',
      'content-disposition': 'attachment; filename="Dusttale-Remastered.zip"',
    });
    let result;
    try {
      result = await downloadInstall({
        name: 'FNF Dusttale Mod Remastered',
        url: 'https://gamebanana.com/dl/456',
        fileName: 'fallback-name.zip',
        sourceId: '456',
        sourceName: 'FNF Dusttale Mod Remastered',
      });
    } finally { restore(); }

    assert.equal(result.downloadName, 'Dusttale-Remastered.zip');
    assert.equal(result.archiveType, 'zip');
    assert.equal(await fsp.readFile(path.join(result.dir, 'README.txt'), 'utf8'), 'This is a source mod pack.\n');
    assert.equal(await fsp.readFile(path.join(result.dir, 'assets', 'data.json'), 'utf8'), '{"song":"Dusttale"}\n');
    const metadata = JSON.parse(await fsp.readFile(path.join(result.dir, '.funkforge_meta.json'), 'utf8'));
    assert.equal(metadata.downloadName, 'Dusttale-Remastered.zip');
    assert.equal(metadata.sourceId, '456');
    assert.deepEqual((await fsp.readdir(mods)).sort(), ['FNF Dusttale Mod Remastered']);
  });
});

test('rejects unsafe archive paths before they can escape the install folder', () => {
  const root = path.join(os.tmpdir(), 'funkforge-archive-root');
  assert.throws(() => safeArchiveEntryPath('../outside.txt', root), /unsafe path/);
  assert.throws(() => safeArchiveEntryPath('C:\\Windows\\outside.txt', root), /unsafe path/);
});

test('removes the staging folder when a download claims to be a ZIP but is corrupt', async () => {
  await withModsFolder(async (mods) => {
    const restore = stubHttpsResponse(Buffer.from('PK\x03\x04not-a-real-zip'), {
      'content-type': 'application/zip',
    });
    try {
      await assert.rejects(
        downloadInstall({ name: 'Corrupt Mod', url: 'https://gamebanana.com/dl/789', fileName: 'mod.zip' }),
      );
    } finally { restore(); }
    assert.deepEqual(await fsp.readdir(mods), []);
  });
});

test('browser update check reports a newer GitHub release without claiming self-install', async () => {
  const release = {
    tag_name: 'v2.0.3',
    name: 'FunkForge (Beta) v2.0.3',
    body: '## Improvements\\n- Better updates',
    published_at: '2026-11-14T00:00:00Z',
    html_url: 'https://github.com/Makerxm800/FunkForge/releases/tag/v2.0.3',
  };
  const restore = stubHttpsResponse(Buffer.from(JSON.stringify(release)), {
    'content-type': 'application/json; charset=utf-8',
  });
  const { server, url } = await startServer({
    rendererDir: path.join(__dirname, '..', 'renderer'),
    port: 0,
    host: '127.0.0.1',
  });
  try {
    const response = await fetch(new URL('/api/update-check', url));
    assert.equal(response.status, 200);
    const status = await response.json();
    assert.equal(status.phase, 'available');
    assert.equal(status.currentVersion, '2.0.2');
    assert.equal(status.version, '2.0.3');
    assert.equal(status.canInstall, false);
    assert.equal(status.releaseUrl, release.html_url);
    assert.match(status.releaseNotes, /Better updates/);
  } finally {
    restore();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('browser update check labels an unreleased preview build accurately', async () => {
  const release = {
    tag_name: 'v2.0.1',
    name: 'FunkForge (Beta) v2.0.1',
    body: 'Previous stable release',
    published_at: '2026-10-20T00:00:00Z',
    html_url: 'https://github.com/Makerxm800/FunkForge/releases/tag/v2.0.1',
  };
  const restore = stubHttpsResponse(Buffer.from(JSON.stringify(release)), {
    'content-type': 'application/json; charset=utf-8',
  });
  const { server, url } = await startServer({
    rendererDir: path.join(__dirname, '..', 'renderer'),
    port: 0,
    host: '127.0.0.1',
  });
  try {
    const response = await fetch(new URL('/api/update-check', url));
    assert.equal(response.status, 200);
    const status = await response.json();
    assert.equal(status.phase, 'current');
    assert.match(status.message, /preview build is newer/);
    assert.equal(status.version, '2.0.1');
  } finally {
    restore();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('does not run local executables from the browser preview backend', async () => {
  const { server, url } = await startServer({
    rendererDir: path.join(__dirname, '..', 'renderer'),
    port: 0,
    host: '127.0.0.1',
  });
  try {
    const response = await fetch(new URL('/api/launch', url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ exe: path.join(testHome, 'game.exe') }),
    });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /only available in the desktop app/);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test.after(async () => {
  await fsp.rm(testHome, { recursive: true, force: true });
});
