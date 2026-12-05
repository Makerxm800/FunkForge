'use strict';
/**
 * FunkForge (Beta) — local backend.
 *
 * Runs inside the Electron main process, and also standalone (`--serve-only`)
 * for development and browser previews. Because the renderer talks to it over
 * plain HTTP, the exact same UI works in the packaged app and in a browser.
 *
 * Owns everything the renderer can't do for itself:
 *   • proxying + caching the GameBanana API and its images
 *   • reading/writing the local mods folder
 *   • downloading and extracting mod archives
 *   • launching the game, and OS-level folder/notifications
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const crypto = require('crypto');
const yauzl = require('yauzl');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { spawn } = require('child_process');

// Guard the require with `process.versions.electron` rather than a bare
// try/catch: electron's npm shim *synchronously* spawns its installer when
// path.txt is missing (spawnSync), which would block startup -- potentially
// for a long time on a slow network -- just because we peeked at the module.
// `process.versions.electron` is only set when we're really inside Electron.
const inElectron = !!process.versions.electron;
let electron = null;
if (inElectron) {
  try { electron = require('electron'); } catch (_) { /* not usable */ }
}

const APP_VERSION = require('../package.json').version;
const GB_API = 'https://gamebanana.com/apiv11';
const FNF_GAME_ID = 8694;
const UA = `FunkForge/${APP_VERSION}`;
const DEFAULT_MODS_FOLDER = path.join(os.homedir(), 'FunkForgeMods');
// Shared images (the logo) live outside renderer/ and are served under /assets/
const ASSETS_DIR = path.join(__dirname, '..', 'assets');
const META_FILE = '.funkforge_meta.json';

const DEFAULT_CONFIG = {
  modsFolder: DEFAULT_MODS_FOLDER,
  gameExe: '',
  theme: 'midnight',
  view: 'grid',
  perPage: 48,
  minDownloads: 0,
  useProxyImages: true,
  osNotifications: true,
};

// ---------------------------------------------------------------- data dirs

function dataDir() {
  if (inElectron) {
    try { return electron.app.getPath('userData'); } catch (_) { /* fall through */ }
  }
  return path.join(os.homedir(), '.funkforge');
}

const DIRS = {
  root: dataDir(),
  cache: path.join(dataDir(), 'cache'),
  images: path.join(dataDir(), 'cache', 'images'),
  mods: null, // set from config
};

function configPath() { return path.join(DIRS.root, 'config.json'); }
function historyPath() { return path.join(DIRS.root, 'history.json'); }

function ensureDirs() {
  for (const d of [DIRS.root, DIRS.cache, DIRS.images]) {
    try { fs.mkdirSync(d, { recursive: true }); } catch (_) { /* ignore */ }
  }
}

function loadConfig() {
  try {
    const raw = fs.readFileSync(configPath(), 'utf8');
    return { ...DEFAULT_CONFIG, ...JSON.parse(raw) };
  } catch (_) {
    return { ...DEFAULT_CONFIG };
  }
}

function saveConfig(cfg) {
  ensureDirs();
  fs.writeFileSync(configPath(), JSON.stringify(cfg, null, 2));
  DIRS.mods = cfg.modsFolder;
  return cfg;
}

function readHistory() {
  try { return JSON.parse(fs.readFileSync(historyPath(), 'utf8')); } catch (_) { return []; }
}

function writeHistory(entries) {
  ensureDirs();
  try { fs.writeFileSync(historyPath(), JSON.stringify(entries.slice(0, 500), null, 2)); } catch (_) { /* ignore */ }
}

function logHistory(kind, name, detail = '') {
  const entries = readHistory();
  entries.unshift({ kind, name, detail, ts: Date.now() });
  writeHistory(entries);
  return entries;
}

// ------------------------------------------------------------------- http up

function httpsGet(url, { timeout = 20000, headers = {} } = {}, redirects = 0) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
      if (target.protocol !== 'https:') throw new Error('download URL must use HTTPS');
      if (redirects > 8) throw new Error('too many redirects');
    } catch (err) { reject(err); return; }

    let req;
    try {
      req = https.get(target, { headers: { 'User-Agent': UA, Accept: '*/*', ...headers } }, (res) => {
        // GameBanana downloads redirect to their CDN; keep HTTPS and cap hops.
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          let next;
          try { next = new URL(res.headers.location, target); } catch (err) { reject(err); return; }
          if (next.protocol !== 'https:') {
            reject(new Error('GameBanana redirected to a non-secure download URL'));
            return;
          }
          httpsGet(next.toString(), { timeout, headers }, redirects + 1).then(resolve, reject);
          return;
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let buf = Buffer.concat(chunks);
          const enc = (res.headers['content-encoding'] || '').toLowerCase();
          try {
            if (enc === 'gzip') buf = zlib.gunzipSync(buf);
            else if (enc === 'deflate') buf = zlib.inflateSync(buf);
            else if (enc === 'br') buf = zlib.brotliDecompressSync(buf);
          } catch (_) { /* leave as-is */ }
          resolve({ status: res.statusCode, headers: res.headers, body: buf, url: target.toString() });
        });
      });
    } catch (err) { reject(err); return; }
    req.setTimeout(timeout, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

/** Stream a large GameBanana file to disk; only keep a 512-byte signature in RAM. */
async function httpsDownloadToFile(url, destination, { timeout = 180000, headers = {} } = {}, redirects = 0) {
  const target = new URL(url);
  if (target.protocol !== 'https:') throw new Error('download URL must use HTTPS');
  if (redirects > 8) throw new Error('too many redirects');
  await fsp.mkdir(path.dirname(destination), { recursive: true });

  return new Promise((resolve, reject) => {
    let req;
    let settled = false;
    let output = null;
    let outputCreated = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      if (error) {
        if (output) output.destroy();
        if (outputCreated) fsp.rm(destination, { force: true }).catch(() => {});
        reject(error);
      } else resolve(result);
    };

    try {
      req = https.get(target, { headers: { 'User-Agent': UA, Accept: '*/*', ...headers } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          let next;
          try { next = new URL(res.headers.location, target); } catch (err) { finish(err); return; }
          if (next.protocol !== 'https:') {
            finish(new Error('GameBanana redirected to a non-secure download URL'));
            return;
          }
          httpsDownloadToFile(next.toString(), destination, { timeout, headers }, redirects + 1).then(
            (result) => finish(null, result), finish,
          );
          return;
        }

        if (res.statusCode !== 200) {
          const chunks = [];
          let previewSize = 0;
          res.on('data', (chunk) => {
            if (previewSize >= 512) return;
            const part = chunk.subarray(0, 512 - previewSize);
            chunks.push(part);
            previewSize += part.length;
          });
          res.on('end', () => finish(null, {
            status: res.statusCode || 0,
            headers: res.headers,
            url: target.toString(),
            size: previewSize,
            preview: Buffer.concat(chunks),
          }));
          res.on('error', finish);
          return;
        }

        let size = 0;
        let previewSize = 0;
        const previewChunks = [];
        const inspect = new Transform({
          transform(chunk, _encoding, callback) {
            size += chunk.length;
            if (previewSize < 512) {
              const part = chunk.subarray(0, 512 - previewSize);
              previewChunks.push(Buffer.from(part));
              previewSize += part.length;
            }
            callback(null, chunk);
          },
        });
        output = fs.createWriteStream(destination, { flags: 'wx' });
        output.once('open', () => { outputCreated = true; });
        const streams = [res];
        const encoding = String(res.headers['content-encoding'] || '').toLowerCase();
        if (encoding === 'gzip') streams.push(zlib.createGunzip());
        else if (encoding === 'deflate') streams.push(zlib.createInflate());
        else if (encoding === 'br') streams.push(zlib.createBrotliDecompress());
        streams.push(inspect, output);
        pipeline(...streams).then(() => finish(null, {
          status: res.statusCode,
          headers: res.headers,
          url: target.toString(),
          size,
          preview: Buffer.concat(previewChunks),
        }), finish);
      });
    } catch (err) { finish(err); return; }
    req.setTimeout(timeout, () => req.destroy(new Error('download timed out')));
    req.on('error', finish);
  });
}

async function gbGet(pathname, params = {}, tries = 2) {
  const url = new URL(`${GB_API}/${String(pathname).replace(/^\//, '')}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  let lastErr;
  for (let attempt = 0; attempt < tries; attempt += 1) {
    try {
      const res = await httpsGet(url.toString(), { headers: { Accept: 'application/json' } });
      if (res.status === 200) return JSON.parse(res.body.toString('utf8'));
      if (res.status < 500 && res.status !== 429) {
        throw new Error(`GameBanana returned HTTP ${res.status}`);
      }
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
  }
  throw lastErr || new Error('request failed');
}

function compareStableVersions(left, right) {
  const parse = (value) => {
    const match = String(value || '').trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)$/);
    return match ? match.slice(1).map(Number) : null;
  };
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) throw new Error('release version is not a stable semantic version');
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  }
  return 0;
}

async function checkGithubRelease() {
  const response = await httpsGet(
    'https://api.github.com/repos/Makerxm800/FunkForge/releases/latest',
    { headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    } },
  );
  if (response.status !== 200) throw new Error(`GitHub returned HTTP ${response.status || 'no response'}`);

  let release;
  try { release = JSON.parse(response.body.toString('utf8')); } catch (_) {
    throw new Error('GitHub returned invalid release metadata');
  }
  if (!release?.tag_name || release.draft || release.prerelease) {
    throw new Error('No published stable release was found');
  }

  const releaseUrl = /^https:\/\/github\.com\/Makerxm800\/FunkForge\/releases\//i.test(release.html_url || '')
    ? release.html_url
    : 'https://github.com/Makerxm800/FunkForge/releases/latest';
  const version = String(release.tag_name).replace(/^v/i, '');
  const comparison = compareStableVersions(version, APP_VERSION);
  return {
    phase: comparison > 0 ? 'available' : 'current',
    currentVersion: APP_VERSION,
    version,
    releaseName: String(release.name || '').slice(0, 180) || null,
    releaseNotes: String(release.body || '').slice(0, 18000),
    releaseDate: release.published_at || release.created_at || null,
    message: comparison < 0
      ? `This preview build is newer than the latest published release (v${version}).`
      : null,
    canInstall: false,
    releaseUrl,
  };
}

// ------------------------------------------------------------- normalization

const ENGINES = [
  ['Psych Engine', ['psych']],
  ['Kade Engine', ['kade']],
  ['Codename Engine', ['codename']],
  ['Forever Engine', ['forever']],
  ['Andromeda Engine', ['andromeda']],
  ['V-Slice', ['v-slice', 'vslice', 'vanilla']],
  ['FPS Plus', ['fps plus']],
  ["Mic'd Up", ["mic'd up", 'micdup']],
];

function detectEngine(text = '') {
  const t = String(text).toLowerCase();
  for (const [name, keys] of ENGINES) {
    if (keys.some((k) => t.includes(k))) return name;
  }
  return 'Other';
}

const OFFICIAL_SUBMITTERS = new Set([
  'ninjamuffin99', 'phantomarcade', 'phantomarcade3k', 'evilsk8r',
  'kawaisprite', "funkin' crew", 'funkin crew', 'the funkin crew',
]);

function isOfficial(rec) {
  const sub = String(rec?._aSubmitter?._sName || '').toLowerCase().trim();
  return OFFICIAL_SUBMITTERS.has(sub);
}

function previewImages(rec) {
  const imgs = rec?._aPreviewMedia?._aImages || [];
  return imgs.map((i) => `${i._sBaseUrl || ''}/${i._sFile || ''}`.replace(/([^:])\/{2,}/g, '$1/'))
    .filter((u) => u && u !== '/');
}

function numericStat(rec, ...keys) {
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(rec || {}, key) || rec[key] == null || rec[key] === '') continue;
    const value = Number(rec[key]);
    if (Number.isFinite(value) && value >= 0) return value;
  }
  return null;
}

function normalize(rec, model = 'Mod') {
  const imgs = previewImages(rec);
  const resolvedModel = rec._sModelName || model;
  const modelPath = { Mod: 'mods', Tool: 'tools', Sound: 'sounds', Wip: 'wips' }[resolvedModel] || 'mods';
  const added = numericStat(rec, '_tsDateAdded');
  return {
    id: rec._idRow,
    model: resolvedModel,
    name: rec._sName || 'Untitled',
    author: rec._aSubmitter?._sName || 'Unknown',
    downloads: numericStat(rec, '_nDownloadCount'),
    likes: numericStat(rec, '_nLikeCount'),
    views: numericStat(rec, '_nViewCount'),
    favorites: numericStat(rec, '_nFavoriteCount', '_nFavoritedCount', '_nFavoritesCount', '_nFavouriteCount', '_nFavouritesCount'),
    subscribers: numericStat(rec, '_nSubscriberCount', '_nFollowerCount'),
    comments: numericStat(rec, '_nCommentCount'),
    added,
    modified: numericStat(rec, '_tsDateModified') ?? added,
    images: imgs,
    engine: detectEngine(rec._sName || ''),
    official: isOfficial(rec),
    url: rec._sProfileUrl || `https://gamebanana.com/${modelPath}/${rec._idRow}`,
  };
}

function parseList(data, perPage) {
  if (!data) return { records: [], more: false };
  if (Array.isArray(data)) return { records: data, more: data.length >= perPage };
  const records = data._aRecords || [];
  const meta = data._aMetadata || {};
  const more = '_bIsComplete' in meta ? !meta._bIsComplete : records.length >= perPage;
  return { records, more };
}

const SORT_MAP = {
  best_match: 'Generic_MostDownloaded',
  downloads: 'Generic_MostDownloaded',
  likes: 'Generic_MostLiked',
  new: 'Generic_Newest',
  updated: 'Generic_LastUpdated',
  name: 'Generic_Alphabetical',
};

async function browse({ page = 1, perPage = 48, sort = 'downloads' }) {
  const apiSort = SORT_MAP[sort] || SORT_MAP.downloads;
  try {
    const data = await gbGet('Mod/Index', {
      _nPerpage: perPage,
      _nPage: page,
      '_aFilters[Generic_Game]': FNF_GAME_ID,
      _sSort: apiSort,
    });
    const { records, more } = parseList(data, perPage);
    const mods = records.filter((r) => (r._sModelName || 'Mod') === 'Mod');
    if (mods.length || page === 1) return { items: mods.map((r) => normalize(r)), more };
  } catch (err) {
    console.warn('[gb] Mod/Index failed:', err.message);
  }
  const data = await gbGet(`Game/${FNF_GAME_ID}/Subfeed`, {
    _nPage: page, _nPerpage: perPage, _sSort: 'default',
  });
  const { records, more } = parseList(data, perPage);
  return {
    items: records.filter((r) => (r._sModelName || 'Mod') === 'Mod').map((r) => normalize(r)),
    more,
  };
}

async function search({ query, page = 1, perPage = 48 }) {
  const models = ['Mod', 'Tool', 'Sound'];
  const results = await Promise.all(models.map(async (m) => {
    try {
      const data = await gbGet('Util/Search/Results', {
        _sModelName: m,
        _sSearchString: query,
        _idGameRow: FNF_GAME_ID,
        _nPerpage: perPage,
        _nPage: page,
      });
      return parseList(data, perPage).records.map((r) => normalize(r, m));
    } catch (_) { return []; }
  }));
  const seen = new Set();
  const items = [];
  for (const list of results) {
    for (const it of list) {
      const key = `${it.model}:${it.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(it);
    }
  }
  return { items, more: items.length >= perPage };
}

// ------------------------------------------------------------------ zip tool

/**
 * ZIP extractor with ZIP64 support and explicit path/symlink checks.
 * GameBanana archives can be large; streams each entry instead of loading the
 * whole archive into memory. Untrusted archives are never allowed to write
 * outside the temporary install directory.
 */
function safeArchiveEntryPath(rawName, dest) {
  const name = String(rawName || '').replace(/\\/g, '/');
  if (!name || name.includes('\0') || name.startsWith('/') || /^[a-z]:/i.test(name)) {
    throw new Error(`unsafe path in archive: ${name || '(empty)'}`);
  }
  const resolvedRoot = path.resolve(dest);
  const outPath = path.resolve(resolvedRoot, ...name.split('/'));
  const relative = path.relative(resolvedRoot, outPath);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    if (!relative) return outPath; // the archive's root directory entry
    throw new Error(`unsafe path in archive: ${name}`);
  }
  return outPath;
}

async function extractZip(zipPath, dest) {
  await fsp.mkdir(dest, { recursive: true });
  const root = path.resolve(dest);

  return new Promise((resolve, reject) => {
    let zip;
    let finished = false;
    let fileCount = 0;

    const fail = (err) => {
      if (finished) return;
      finished = true;
      try { zip?.close(); } catch (_) { /* ignore */ }
      reject(err);
    };

    yauzl.open(zipPath, {
      lazyEntries: true,
      autoClose: true,
      decodeStrings: true,
      strictFileNames: true,
      validateEntrySizes: true,
    }, (openErr, archive) => {
      if (openErr) { fail(openErr); return; }
      zip = archive;

      zip.on('error', fail);
      zip.on('end', () => {
        if (finished) return;
        finished = true;
        if (!fileCount) reject(new Error('archive contained no files'));
        else resolve({ dir: dest, fileCount });
      });
      zip.on('entry', (entry) => {
        if (finished) return;
        (async () => {
          if (entry.generalPurposeBitFlag & 0x1) {
            throw new Error('password-protected ZIP files are not supported');
          }
          const unixMode = (entry.externalFileAttributes >>> 16) & 0xffff;
          if ((unixMode & 0xf000) === 0xa000) {
            throw new Error('ZIP files containing symbolic links are not supported');
          }

          const outPath = safeArchiveEntryPath(entry.fileName, root);
          const isDirectory = entry.fileName.endsWith('/') || (entry.externalFileAttributes & 0x10) === 0x10;
          if (isDirectory) {
            await fsp.mkdir(outPath, { recursive: true });
            zip.readEntry();
            return;
          }

          await fsp.mkdir(path.dirname(outPath), { recursive: true });
          const input = await new Promise((res, rej) => {
            zip.openReadStream(entry, (streamErr, stream) => streamErr ? rej(streamErr) : res(stream));
          });
          const output = fs.createWriteStream(outPath, { flags: 'w' });
          await pipeline(input, output);
          fileCount += 1;
          zip.readEntry();
        })().catch(fail);
      });
      zip.readEntry();
    });
  });
}

/**
 * Strip a redundant wrapper folder.
 *
 * Most mod archives ship as `MyMod/...` inside the zip, so extracting straight
 * into `mods/MyMod/` would leave an annoying extra nesting level. If the
 * archive's entire content is a single top-level folder, lift it out — the same
 * thing GitHub's ZIPs and Extract-Here do.
 *
 * We deliberately stop after one level: a mod whose only top-level entry is a
 * real content folder (e.g. `assets/`) should keep its structure.
 */
async function unwrapIfNeeded(dir) {
  let entries = await fsp.readdir(dir, { withFileTypes: true });
  entries = entries.filter((e) => !e.name.startsWith('.'));
  if (entries.length !== 1 || !entries[0].isDirectory()) return dir;

  const inner = path.join(dir, entries[0].name);
  const tmp = `${dir}.unwrap-${Date.now()}`;
  await fsp.rename(inner, tmp);
  for (const e of await fsp.readdir(tmp)) {
    await fsp.rename(path.join(tmp, e), path.join(dir, e));
  }
  await fsp.rm(tmp, { recursive: true, force: true });
  return dir;
}

// ------------------------------------------------------------- local library

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);

async function dirSize(dir) {
  let total = 0;
  const walk = async (d, depth = 0) => {
    if (depth > 6) return;
    let entries;
    try { entries = await fsp.readdir(d, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p, depth + 1);
      else {
        try { total += (await fsp.stat(p)).size; } catch (_) { /* ignore */ }
      }
    }
  };
  await walk(dir);
  return total;
}

async function findFiles(dir, predicate, maxDepth = 3, depth = 0) {
  const out = [];
  if (depth > maxDepth) return out;
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...await findFiles(p, predicate, maxDepth, depth + 1));
    else if (predicate(p, e.name)) out.push(p);
  }
  return out;
}

async function scanLocalMods() {
  const root = DIRS.mods || loadConfig().modsFolder;
  if (!root) return { folder: '', mods: [] };
  let entries;
  try { entries = await fsp.readdir(root, { withFileTypes: true }); } catch (_) {
    return { folder: root, mods: [], missing: true };
  }
  const mods = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    const dir = path.join(root, e.name);
    const [size, exes, imgs] = await Promise.all([
      dirSize(dir),
      findFiles(dir, (p, n) => /\.exe$/i.test(n) && !/unins|crashpad|vcredist/i.test(n), 6),
      findFiles(dir, (p, n) => IMAGE_EXT.has(path.extname(n).toLowerCase()), 2),
    ]);
    let meta = {};
    try { meta = JSON.parse(await fsp.readFile(path.join(dir, META_FILE), 'utf8')); } catch (_) { /* none */ }
    imgs.sort();
    mods.push({
      name: e.name,
      dir,
      size,
      engine: detectEngine(e.name),
      exe: exes[0] || null,
      preview: imgs[0] || null,
      installedAt: meta.installedAt || null,
      sourceId: meta.sourceId || null,
      sourceName: meta.sourceName || null,
      downloadName: meta.downloadName || null,
      downloadSize: Number(meta.downloadSize) || null,
      archiveType: meta.archiveType || null,
    });
  }
  mods.sort((a, b) => a.name.localeCompare(b.name));
  return { folder: root, mods };
}

// ----------------------------------------------------------------- downloads

function responseFileName(headers = {}) {
  const value = String(headers['content-disposition'] || '');
  const encoded = value.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
  if (encoded) {
    try { return decodeURIComponent(encoded[1].replace(/^"|"$/g, '')); } catch (_) { /* use plain name */ }
  }
  const plain = value.match(/filename\s*=\s*(?:"([^"]+)"|([^;]+))/i);
  return plain ? String(plain[1] || plain[2] || '').trim() : '';
}

function safeLeafName(value, fallback) {
  const leaf = path.basename(String(value || '').replace(/\\/g, '/'))
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim().slice(0, 180);
  return leaf || fallback;
}

function isZipPayload(body) {
  return body.length >= 4 && body[0] === 0x50 && body[1] === 0x4b
    && [0x03, 0x05, 0x07].includes(body[2])
    && [0x04, 0x06, 0x08].includes(body[3]);
}

function isHtmlPayload(body, contentType = '') {
  if (/text\/html|application\/xhtml/i.test(contentType)) return true;
  const prefix = body.subarray(0, 512).toString('utf8').replace(/^\uFEFF/, '').trimStart();
  return /^(?:<!doctype\s+html|<html\b|<head\b|<body\b)/i.test(prefix);
}

async function downloadInstall({ name, url, fileName, sourceId, sourceName }) {
  if (!url) throw new Error('no download URL was provided');
  let parsedUrl;
  try { parsedUrl = new URL(url); } catch (_) { throw new Error('GameBanana returned an invalid download URL'); }
  if (parsedUrl.protocol !== 'https:') throw new Error('download links must use HTTPS');

  const cfg = loadConfig();
  const root = path.resolve(cfg.modsFolder);
  ensureDirs();
  await fsp.mkdir(root, { recursive: true });

  const safeName = String(name || 'mod').replace(/[<>:"'/\\|?*\u0000-\u001f]/g, '_').trim().slice(0, 120) || 'mod';
  const tempDownload = path.join(DIRS.cache, `dl-${crypto.randomBytes(12).toString('hex')}.tmp`);
  const stage = path.join(root, `.funkforge-install-${crypto.randomBytes(8).toString('hex')}`);
  try {
    const res = await httpsDownloadToFile(parsedUrl.toString(), tempDownload, { timeout: 180000 });
    if (res.status !== 200 || !res.size) {
      const diagnostic = res.preview?.length
        ? `: ${res.preview.toString('utf8').replace(/\\s+/g, ' ').slice(0, 140)}`
        : '';
      throw new Error(`download failed (HTTP ${res.status || 'no response'})${diagnostic}`);
    }

    const headerName = responseFileName(res.headers);
    const urlName = path.basename(new URL(res.url || parsedUrl).pathname);
    const originalName = safeLeafName(headerName || fileName || urlName, `${safeName}.bin`);
    const ext = path.extname(originalName).toLowerCase();
    const contentType = String(res.headers['content-type'] || '').toLowerCase();
    if (isHtmlPayload(res.preview, contentType)) {
      throw new Error(`GameBanana returned a web page instead of “${originalName}” (${res.size} B). Open the mod page and choose a real downloadable file.`);
    }
    if (['.7z', '.rar'].includes(ext)) {
      throw new Error(`“${originalName}” is a ${ext.slice(1).toUpperCase()} archive. Download a ZIP version from GameBanana to install it here.`);
    }

    const zipMagic = isZipPayload(res.preview);
    const expectsZip = ext === '.zip' || /application\/(?:zip|x-zip|x-zip-compressed)/i.test(contentType);
    if (expectsZip && !zipMagic) {
      throw new Error(`“${originalName}” was not a valid ZIP archive. The download may be incomplete; try again or open the GameBanana page.`);
    }
    const isArchive = zipMagic || expectsZip;

    await fsp.mkdir(stage, { recursive: true });
    if (isArchive) {
      await extractZip(tempDownload, stage);
      await unwrapIfNeeded(stage);
    } else {
      // Direct assets such as EXE, JSON or image files keep their source name.
      await fsp.copyFile(tempDownload, path.join(stage, originalName), fs.constants.COPYFILE_EXCL);
    }

    await fsp.writeFile(path.join(stage, META_FILE), JSON.stringify({
      installedAt: Date.now(), sourceId, sourceName,
      downloadName: originalName,
      downloadSize: res.size,
      archiveType: isArchive ? 'zip' : null,
    }, null, 2));

    let target = path.join(root, safeName);
    let n = 1;
    while (fs.existsSync(target)) { n += 1; target = path.join(root, `${safeName} (${n})`); }
    await fsp.rename(stage, target);
    logHistory('install', path.basename(target), `installed to ${target}`);
    return {
      ok: true,
      dir: target,
      name: path.basename(target),
      downloadName: originalName,
      downloadSize: res.size,
      archiveType: isArchive ? 'zip' : null,
    };
  } catch (err) {
    await fsp.rm(stage, { recursive: true, force: true }).catch(() => {});
    throw err;
  } finally {
    await fsp.rm(tempDownload, { force: true }).catch(() => {});
  }
}

// ------------------------------------------------------------ image caching

const inflight = new Map();

function imageCacheFile(url) {
  const key = crypto.createHash('sha1').update(url).digest('hex');
  const ext = (path.extname(new URL(url).pathname) || '.img').slice(0, 8);
  return path.join(DIRS.images, `${key}${ext}`);
}

async function fetchImage(url) {
  ensureDirs();
  const file = imageCacheFile(url);
  try {
    const st = await fsp.stat(file);
    if (st.size > 0) return { body: await fsp.readFile(file), cached: true };
  } catch (_) { /* not cached */ }

  if (inflight.has(url)) return inflight.get(url);
  const p = (async () => {
    const res = await httpsGet(url, { timeout: 20000 });
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    try { await fsp.writeFile(file, res.body); } catch (_) { /* ignore */ }
    return { body: res.body, cached: false };
  })();
  inflight.set(url, p);
  try { return await p; } finally { inflight.delete(url); }
}

// ------------------------------------------------------------------- routing

function sendJson(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function serveStatic(res, filePath) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 2e6) req.destroy(); });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch (_) { resolve({}); } });
  });
}

async function handleApi(req, res, url) {
  const pathname = url.pathname;
  const q = url.searchParams;

  try {
    if (pathname === '/api/update-check' && req.method === 'GET') {
      const status = await checkGithubRelease();
      return sendJson(res, 200, status);
    }

    if (pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, electron: inElectron, version: APP_VERSION });
    }

    if (pathname === '/api/meta') {
      const cfg = loadConfig();
      DIRS.mods = cfg.modsFolder;
      return sendJson(res, 200, {
        version: APP_VERSION,
        name: 'FunkForge (Beta)',
        platform: process.platform,
        electron: inElectron,
        config: cfg,
        canOpenFolder: inElectron,
      });
    }

    if (pathname === '/api/config' && req.method === 'GET') {
      return sendJson(res, 200, loadConfig());
    }

    if (pathname === '/api/config' && req.method === 'POST') {
      const patch = await readBody(req);
      const next = { ...loadConfig(), ...patch };
      if (patch.modsFolder) {
        try { await fsp.mkdir(patch.modsFolder, { recursive: true }); } catch (_) { /* ignore */ }
      }
      saveConfig(next);
      logHistory('settings', 'Configuration', 'settings updated');
      return sendJson(res, 200, next);
    }

    if (pathname === '/api/history') {
      return sendJson(res, 200, readHistory());
    }

    if (pathname === '/api/history/clear' && req.method === 'POST') {
      writeHistory([]);
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/browse') {
      const data = await browse({
        page: Number(q.get('page') || 1),
        perPage: Number(q.get('perPage') || 48),
        sort: q.get('sort') || 'downloads',
      });
      return sendJson(res, 200, data);
    }

    if (pathname === '/api/search') {
      const data = await search({
        query: q.get('q') || '',
        page: Number(q.get('page') || 1),
        perPage: Number(q.get('perPage') || 48),
      });
      return sendJson(res, 200, data);
    }

    if (pathname.startsWith('/api/details/')) {
      const [, , , model, id] = pathname.split('/');
      const data = await gbGet(`${model || 'Mod'}/${id}/ProfilePage`);
      const rawFiles = Array.isArray(data._aFiles)
        ? data._aFiles
        : Object.values(data._aFiles || {});
      const files = rawFiles.map((f) => {
        const fileId = f?._idRow || f?._idFileRow;
        const url = f?._sDownloadUrl || (fileId ? `https://gamebanana.com/dl/${fileId}` : '');
        if (!url || !/^https:\/\//i.test(url)) return null;
        return {
          id: fileId || null,
          name: f._sFile || f._sFilename || (fileId ? `${model}-${fileId}` : 'Download'),
          size: Number(f._nFilesize) || 0,
          url,
          added: Number(f._tsDateAdded) || 0,
        };
      }).filter(Boolean).sort((a, b) => (b.added - a.added) || (b.size - a.size));
      const text = String(data._sText || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '');
      return sendJson(res, 200, { description: text.trim() || '(no description)', files });
    }

    if (pathname === '/api/local') {
      const data = await scanLocalMods();
      return sendJson(res, 200, data);
    }

    if (pathname === '/api/install' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.url) return sendJson(res, 400, { error: 'missing download url' });
      const out = await downloadInstall(body);
      return sendJson(res, 200, out);
    }

    if (pathname === '/api/uninstall' && req.method === 'POST') {
      const { dir } = await readBody(req);
      const cfg = loadConfig();
      const root = path.resolve(cfg.modsFolder);
      const target = path.resolve(dir || '');
      if (!target || !target.startsWith(root)) {
        return sendJson(res, 400, { error: 'refusing to delete outside the mods folder' });
      }
      await fsp.rm(target, { recursive: true, force: true });
      logHistory('uninstall', path.basename(target), target);
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/launch' && req.method === 'POST') {
      if (!inElectron) return sendJson(res, 400, { error: 'launching is only available in the desktop app' });
      if (process.platform !== 'win32') {
        return sendJson(res, 400, { error: 'launching Windows game executables is currently supported on Windows only' });
      }
      const { exe } = await readBody(req);
      const root = path.resolve(loadConfig().modsFolder);
      const target = path.resolve(String(exe || ''));
      const relative = path.relative(root, target);
      if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        return sendJson(res, 400, { error: 'executable must be inside the mods folder' });
      }
      let stat;
      try { stat = await fsp.stat(target); } catch (_) { return sendJson(res, 400, { error: 'executable not found' }); }
      if (!stat.isFile() || path.extname(target).toLowerCase() !== '.exe') {
        return sendJson(res, 400, { error: 'a Windows executable was not found' });
      }

      const child = spawn(target, [], {
        cwd: path.dirname(target), detached: true, stdio: 'ignore', windowsHide: true,
      });
      await new Promise((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
      child.unref();
      logHistory('launch', path.basename(target), target);
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/open-folder' && req.method === 'POST') {
      const { dir } = await readBody(req);
      if (!inElectron) return sendJson(res, 200, { ok: false, reason: 'not available in browser mode' });
      electron.shell.openPath(dir);
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/img') {
      const target = q.get('url');
      if (!target || !/^https?:\/\//i.test(target)) {
        return sendJson(res, 400, { error: 'bad url' });
      }
      const { body, cached } = await fetchImage(target);
      res.writeHead(200, {
        'Content-Type': 'image/*',
        'Content-Length': body.length,
        'Cache-Control': 'public, max-age=86400',
        'X-FF-Cache': cached ? 'hit' : 'miss',
      });
      return res.end(body);
    }

    // Local file served from disk (previews inside installed mods).
    if (pathname === '/api/local-img') {
      const file = q.get('path');
      const cfg = loadConfig();
      const root = path.resolve(cfg.modsFolder);
      const target = path.resolve(file || '');
      if (!target.startsWith(root)) return sendJson(res, 400, { error: 'outside mods folder' });
      const data = await fsp.readFile(target);
      res.writeHead(200, { 'Content-Type': 'image/*', 'Content-Length': data.length });
      return res.end(data);
    }

    return sendJson(res, 404, { error: `no route for ${pathname}` });
  } catch (err) {
    console.error('[api]', pathname, err.message);
    return sendJson(res, 502, { error: err.message, offline: true });
  }
}

// ------------------------------------------------------------------- startup

function startServer({ rendererDir, port = 0, host = '127.0.0.1' } = {}) {
  ensureDirs();
  DIRS.mods = loadConfig().modsFolder;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      });
      return res.end();
    }
    if (url.pathname.startsWith('/api/')) return handleApi(req, res, url);

    // /assets/* -> the shared assets folder, so the renderer can use the logo
    // without us keeping a second copy inside renderer/.
    if (url.pathname.startsWith('/assets/')) {
      const rel = path.normalize(decodeURIComponent(url.pathname.slice(8)))
        .replace(/^(\.\.[/\\])+/, '');
      return serveStatic(res, path.join(ASSETS_DIR, rel));
    }

    let rel = decodeURIComponent(url.pathname);
    if (rel === '/' || rel === '') rel = '/index.html';
    const filePath = path.join(rendererDir, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
    if (!filePath.startsWith(path.resolve(rendererDir))) {
      res.writeHead(403); return res.end('forbidden');
    }
    return serveStatic(res, filePath);
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, host, () => {
      const actual = server.address().port;
      resolve({ server, port: actual, url: `http://127.0.0.1:${actual}/` });
    });
  });
}

// Allow `node electron/server.js --serve-only --host 0.0.0.0 --port 8756`
if (require.main === module) {
  const argv = process.argv.slice(2);
  const get = (flag, dflt) => {
    const i = argv.indexOf(flag);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
  };
  const host = get('--host', '127.0.0.1');
  const port = Number(get('--port', 8756));
  startServer({
    rendererDir: path.join(__dirname, '..', 'renderer'),
    host,
    port,
  }).then(({ url, port: p }) => {
    console.log(`[FunkForge] server ready at http://${host}:${p}/  (${url})`);
  }).catch((err) => {
    console.error('[FunkForge] failed to start:', err);
    process.exit(1);
  });
}

module.exports = {
  startServer, loadConfig, saveConfig, DIRS, dataDir, logHistory, scanLocalMods,
  extractZip, downloadInstall, safeArchiveEntryPath, isZipPayload, isHtmlPayload, normalize,
};
