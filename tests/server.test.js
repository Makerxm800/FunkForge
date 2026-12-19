'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

process.env.FUNKFORGE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-test-'));

const server = require('../electron/server');
const { CURATED_TOOLS, validateCuratedTools } = require('../electron/tools');

test('normalize: missing download count is null, never a fake zero', () => {
  // Shape verified live from GameBanana Mod/Index + Util/Search (2026-12-19):
  // likes/views present, _nDownloadCount absent.
  const item = server.normalize({
    _idRow: 44334, _sModelName: 'Mod', _sName: 'The Full-Ass Tricky Mod',
    _aSubmitter: { _sName: 'Banbuds' }, _nLikeCount: 3206, _nViewCount: 9528073,
    _tsDateAdded: 1615930285, _aPreviewMedia: { _aImages: [] },
  });
  assert.equal(item.downloads, null);
  assert.equal(item.likes, 3206);
  assert.equal(item.views, 9528073);
});

test('normalize: profile-page shape carries the real download count', () => {
  const item = server.normalize({
    _idRow: 44334, _sName: 'Tricky', _nDownloadCount: 4691736,
    _nLikeCount: 3206, _nViewCount: 9528073,
  });
  assert.equal(item.downloads, 4691736);
});

test('min-downloads filter uses real numbers and keeps unknowns', () => {
  const items = [
    { name: 'a', downloads: 10 }, { name: 'b', downloads: 5000 },
    { name: 'c', downloads: null },
  ];
  assert.deepEqual(
    server.applyMinDownloads(items, 1000).map((i) => i.name), ['b', 'c']);
  assert.equal(server.applyMinDownloads(items, 0).length, 3);
});

test('sortItems sorts by live stats, dates and name', () => {
  const items = [
    { name: 'Beta', downloads: 5, likes: 9, views: 1, added: 2, modified: 3 },
    { name: 'Alpha', downloads: 50, likes: 1, views: 9, added: 3, modified: 2 },
  ];
  assert.equal(server.sortItems(items, 'downloads')[0].name, 'Alpha');
  assert.equal(server.sortItems(items, 'likes')[0].name, 'Beta');
  assert.equal(server.sortItems(items, 'views')[0].name, 'Alpha');
  assert.equal(server.sortItems(items, 'name')[0].name, 'Alpha');
  assert.equal(server.sortItems(items, 'updated')[0].name, 'Beta');
});

test('engine detection', () => {
  assert.equal(server.detectEngine('Psych Engine mod'), 'Psych Engine');
  assert.equal(server.detectEngine('FPS Plus pack'), 'FPS Plus');
  assert.equal(server.detectEngine('random'), 'Other');
});

test('download URLs must be GameBanana HTTPS', () => {
  assert.equal(server.isAllowedGameBananaUrl('https://gamebanana.com/dl/123'), true);
  assert.equal(server.isAllowedGameBananaUrl('https://files.gamebanana.com/x.zip'), true);
  assert.equal(server.isAllowedGameBananaUrl('http://gamebanana.com/dl/123'), false);
  assert.equal(server.isAllowedGameBananaUrl('https://evil.example/x.zip'), false);
  assert.equal(server.isAllowedGameBananaUrl('https://gamebanana.com.evil.example/x'), false);
  assert.equal(server.isAllowedGameBananaUrl('not a url'), false);
});

test('path containment rejects root itself and sibling prefixes', () => {
  assert.equal(server.isPathInside('/mods', '/mods/MyMod'), true);
  assert.equal(server.isPathInside('/mods', '/mods'), false);
  assert.equal(server.isPathInside('/mods', '/mods-evil/x'), false);
  assert.equal(server.isPathInside('/mods', '/etc/passwd'), false);
});

test('config sanitizer whitelists keys and clamps values', () => {
  const cfg = server.sanitizeConfig({
    theme: 'neon', view: 'weird', minDownloads: -5, perPage: 9999,
    autoCheckUpdates: true, evil: 'x', modsFolder: '/tmp/mods',
  });
  assert.equal(cfg.theme, 'midnight');
  assert.equal(cfg.view, 'grid');
  assert.equal(cfg.minDownloads, 0);
  assert.equal(cfg.perPage, 48);
  assert.equal(cfg.autoCheckUpdates, true);
  assert.equal('evil' in cfg, false);
  assert.equal(server.sanitizeConfig({}).autoCheckUpdates, false);
});

test('version comparison', () => {
  assert.equal(server.compareVersions('2.0.2', '2.0.1'), 1);
  assert.equal(server.compareVersions('2.0.1', '2.0.1'), 0);
  assert.equal(server.compareVersions('v1.9.9', '2.0.0'), -1);
  assert.equal(server.compareVersions('2.1.0-beta', '2.1.0'), -1);
  assert.equal(server.compareVersions('native-v2.2.0', '2.0.1'), null);
});

test('update checker interprets every GitHub outcome honestly', () => {
  const up = server.interpretUpdateResponse(200, {
    tag_name: 'v2.0.2', name: 'FunkForge (Beta) v2.0.2',
    html_url: 'https://github.com/Makerxm800/FunkForge/releases/tag/v2.0.2',
  }, '2.0.1');
  assert.equal(up.state, 'update-available');
  assert.equal(up.latestVersion, '2.0.2');

  const same = server.interpretUpdateResponse(200, { tag_name: 'v2.0.1' }, '2.0.1');
  assert.equal(same.state, 'up-to-date');

  // v2.1.0 is newer than the current upstream release v2.0.2: up to date.
  const newer = server.interpretUpdateResponse(200, { tag_name: 'v2.0.2' }, '2.1.0');
  assert.equal(newer.state, 'up-to-date');
  assert.equal(server.APP_VERSION, '2.1.0');

  assert.equal(server.interpretUpdateResponse(404, null, '2.0.1').state, 'no-release');
  assert.equal(server.interpretUpdateResponse(403, null, '2.0.1').state, 'rate-limited');
  assert.equal(server.interpretUpdateResponse(500, null, '2.0.1').state, 'error');
  assert.equal(server.interpretUpdateResponse(200, { tag_name: 'weird' }, '2.0.1').state, 'error');
});

test('curated tools are all verified-shape entries', () => {
  assert.deepEqual(validateCuratedTools(), []);
  const fps = CURATED_TOOLS.find((t) => t.key === 'fps-plus');
  assert.equal(fps.action, 'install');
  assert.equal(fps.id, 44201);
  const official = CURATED_TOOLS.find((t) => t.key === 'funkin-official');
  assert.equal(official.action, 'official-page');
  assert.match(official.pageUrl, /^https:\/\//);
});

/** Build a tiny zip in memory (stored + deflate entries). */
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data, method = 0 } of entries) {
    const nameBuf = Buffer.from(name);
    const raw = Buffer.from(data);
    const stored = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, stored);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + stored.length;
  }
  const centralSize = centrals.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

test('zip extraction works and blocks traversal', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ff-zip-'));
  const zipPath = path.join(dir, 'mod.zip');
  const dest = path.join(dir, 'out');
  await fsp.writeFile(zipPath, makeZip([
    { name: 'MyMod/data.txt', data: 'hello', method: 8 },
    { name: '../evil.txt', data: 'pwned' },
    { name: '/abs.txt', data: 'abs' },
  ]));
  await server.extractZip(zipPath, dest);
  assert.equal(await fsp.readFile(path.join(dest, 'MyMod/data.txt'), 'utf8'), 'hello');
  assert.equal(fs.existsSync(path.join(dir, 'evil.txt')), false);
  assert.equal(fs.existsSync('/abs.txt'), false);
});

test('archive kind detection', () => {
  assert.equal(server.archiveKind('mod.zip', Buffer.from('PK\x03\x04')), 'zip');
  assert.equal(server.archiveKind('mod.7z', Buffer.alloc(4)), '7z');
  assert.equal(server.archiveKind('mod.rar', Buffer.alloc(4)), '7z');
  assert.equal(server.archiveKind('readme.txt', Buffer.alloc(4)), null);
});

test('local API requires the per-launch token', async () => {
  const { server: httpServer, url, token } = await server.startServer({
    rendererDir: path.join(__dirname, '..', 'renderer'), host: '127.0.0.1', port: 0,
  });
  try {
    const noToken = await fetch(`${url}api/health`);
    assert.equal(noToken.status, 401);
    const withToken = await fetch(`${url}api/health`, { headers: { 'x-ff-token': token } });
    assert.equal(withToken.status, 200);
    const body = await withToken.json();
    assert.equal(body.version, server.APP_VERSION);
    const page = await (await fetch(url)).text();
    assert.match(page, /ff-token/);
    assert.match(page, /data-view="tools"/);
    assert.match(page, /settings-circle/);
  } finally {
    httpServer.close();
  }
});
