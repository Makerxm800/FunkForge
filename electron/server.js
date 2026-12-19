'use strict';
/**
 * FunkForge (Beta) — local backend.
 *
 * Runs inside the Electron main process, and also standalone (`--serve-only`)
 * for development and browser previews. The renderer talks to it over plain
 * HTTP on 127.0.0.1, so the exact same UI works in the packaged app and in a
 * browser. Every /api/ route requires a per-launch token (injected into the
 * served page), so other local programs/websites cannot drive the backend.
 *
 * Owns everything the renderer can't do for itself:
 *   • proxying the GameBanana API (live mod stats) and caching its images
 *   • reading/writing the local mods folder
 *   • downloading (streaming, with progress) and extracting mod archives
 *   • launching mods, OS folder opening, and the GitHub update check
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const inElectron = !!process.versions.electron;
let electron = null;
if (inElectron) {
  try { electron = require('electron'); } catch (_) { /* not usable */ }
}

let APP_VERSION = '2.1.0';
try { APP_VERSION = require('../package.json').version || APP_VERSION; } catch (_) { /* keep */ }

const GB_API = 'https://gamebanana.com/apiv11';
const FNF_GAME_ID = 8694; // Friday Night Funkin' on GameBanana
const UA = `FunkForge/${APP_VERSION}`;
const DEFAULT_MODS_FOLDER = path.join(os.homedir(), 'FunkForgeMods');
const ASSETS_DIR = path.join(__dirname, '..', 'assets');
const META_FILE = '.funkforge_meta.json';
const GITHUB_LATEST = 'https://api.github.com/repos/Makerxm800/FunkForge/releases/latest';
const MAX_DOWNLOAD_BYTES = 8 * 1024 * 1024 * 1024; // 8 GiB hard cap
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_EXTRACT_BYTES = 16 * 1024 * 1024 * 1024;
const MAX_EXTRACT_ENTRIES = 200000;

const THEMES = ['midnight', 'dark', 'light', 'ocean', 'sunset', 'forest', 'rosegold'];
const DEFAULT_CONFIG = {
  modsFolder: DEFAULT_MODS_FOLDER,
  gameExe: '',
  theme: 'midnight',
  view: 'grid',
  perPage: 24,
  minDownloads: 0,
  useProxyImages: true,
  osNotifications: true,
  autoCheckUpdates: false,
};

// ---------------------------------------------------------------- data dirs

function dataDir() {
  if (process.env.FUNKFORGE_DATA_DIR) return process.env.FUNKFORGE_DATA_DIR;
  if (inElectron) {
    try { return electron.app.getPath('userData'); } catch (_) { /* fall through */ }
  }
  return path.join(os.homedir(), '.funkforge');
}

const DIRS = {
  root: dataDir(),
  cache: path.join(dataDir(), 'cache'),
  images: path.join(dataDir(), 'cache', 'images'),
  mods: null,
};

function configPath() { return path.join(DIRS.root, 'config.json'); }
function historyPath() { return path.join(DIRS.root, 'history.json'); }

function ensureDirs() {
  for (const d of [DIRS.root, DIRS.cache, DIRS.images]) {
    try { fs.mkdirSync(d, { recursive: true }); } catch (_) { /* ignore */ }
  }
}

function atomicWrite(file, text) {
  ensureDirs();
  const tmp = `${file}.tmp-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/** Whitelist + type-check config so a corrupt/hand-edited file can't break us. */
function sanitizeConfig(input = {}) {
  const cfg = { ...DEFAULT_CONFIG };
  if (typeof input.modsFolder === 'string' && input.modsFolder.trim()) {
    const raw = input.modsFolder.trim();
    const expanded = raw === '~' ? os.homedir()
      : (raw.startsWith('~/') || raw.startsWith('~\\'))
        ? path.join(os.homedir(), raw.slice(2)) : raw;
    cfg.modsFolder = path.resolve(expanded);
  }
  if (typeof input.gameExe === 'string') cfg.gameExe = input.gameExe.trim();
  if (THEMES.includes(input.theme)) cfg.theme = input.theme;
  if (['grid', 'list'].includes(input.view)) cfg.view = input.view;
  const perPage = Number(input.perPage);
  if (Number.isFinite(perPage)) cfg.perPage = Math.min(48, Math.max(12, Math.round(perPage)));
  const minDownloads = Number(input.minDownloads);
  if (Number.isFinite(minDownloads)) {
    cfg.minDownloads = Math.min(100000000, Math.max(0, Math.round(minDownloads)));
  }
  for (const k of ['useProxyImages', 'osNotifications', 'autoCheckUpdates']) {
    if (typeof input[k] === 'boolean') cfg[k] = input[k];
  }
  return cfg;
}

function loadConfig() {
  try {
    return sanitizeConfig(JSON.parse(fs.readFileSync(configPath(), 'utf8')));
  } catch (_) {
    return { ...DEFAULT_CONFIG };
  }
}

function saveConfig(cfg) {
  const clean = sanitizeConfig(cfg);
  atomicWrite(configPath(), JSON.stringify(clean, null, 2));
  DIRS.mods = clean.modsFolder;
  return clean;
}

function readHistory() {
  try {
    const data = JSON.parse(fs.readFileSync(historyPath(), 'utf8'));
    if (!Array.isArray(data)) return [];
    return data.filter((e) => e && typeof e === 'object' && typeof e.name === 'string')
      .map((e) => ({
        kind: String(e.kind || 'other'),
        name: e.name,
        detail: String(e.detail || ''),
        ts: Number(e.ts) || 0,
      }));
  } catch (_) { return []; }
}

function writeHistory(entries) {
  try { atomicWrite(historyPath(), JSON.stringify(entries.slice(0, 500), null, 2)); } catch (_) { /* ignore */ }
}

function logHistory(kind, name, detail = '') {
  const entries = readHistory();
  entries.unshift({ kind, name, detail, ts: Date.now() });
  writeHistory(entries);
  return entries;
}

// --------------------------------------------------------------- path safety

/** True only when `target` is strictly inside `root` (never root itself). */
function isPathInside(root, target) {
  const r = path.resolve(root);
  const t = path.resolve(target);
  return t !== r && t.startsWith(r + path.sep);
}

function isPathInsideOrEqual(root, target) {
  const r = path.resolve(root);
  const t = path.resolve(target);
  return t === r || t.startsWith(r + path.sep);
}

// ------------------------------------------------------------------- http up

function hostIs(hostname, domain) {
  const h = String(hostname || '').toLowerCase();
  return h === domain || h.endsWith(`.${domain}`);
}

/** Download/image URLs may only point at GameBanana over HTTPS. */
function isAllowedGameBananaUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && hostIs(u.hostname, 'gamebanana.com');
  } catch (_) { return false; }
}

function httpsGet(url, { timeout = 20000, headers = {}, maxBytes = 32 * 1024 * 1024, validate = null, redirects = 5 } = {}) {
  return new Promise((resolve, reject) => {
    if (validate && !validate(url)) { reject(new Error('blocked URL host')); return; }
    let req;
    try {
      req = https.get(url, { headers: { 'User-Agent': UA, Accept: '*/*', ...headers } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          if (redirects <= 0) { reject(new Error('too many redirects')); return; }
          const next = new URL(res.headers.location, url).toString();
          httpsGet(next, { timeout, headers, maxBytes, validate, redirects: redirects - 1 })
            .then(resolve, reject);
          return;
        }
        const chunks = [];
        let total = 0;
        res.on('data', (c) => {
          total += c.length;
          if (total > maxBytes) { req.destroy(new Error('response too large')); return; }
          chunks.push(c);
        });
        res.on('end', () => {
          let buf = Buffer.concat(chunks);
          const enc = (res.headers['content-encoding'] || '').toLowerCase();
          try {
            if (enc === 'gzip') buf = zlib.gunzipSync(buf);
            else if (enc === 'deflate') buf = zlib.inflateSync(buf);
            else if (enc === 'br') buf = zlib.brotliDecompressSync(buf);
          } catch (_) { /* leave as-is */ }
          resolve({ status: res.statusCode, headers: res.headers, body: buf });
        });
      });
    } catch (err) { reject(err); return; }
    req.setTimeout(timeout, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

/** Stream a download to disk with progress. Never buffers a mod in memory. */
function httpsDownloadToFile(url, dest, { timeout = 600000, onProgress = null, redirects = 5 } = {}) {
  return new Promise((resolve, reject) => {
    if (!isAllowedGameBananaUrl(url)) { reject(new Error('download URL is not a GameBanana HTTPS link')); return; }
    const req = https.get(url, { headers: { 'User-Agent': UA, Accept: '*/*' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirects <= 0) { reject(new Error('too many redirects')); return; }
        const next = new URL(res.headers.location, url).toString();
        httpsDownloadToFile(next, dest, { timeout, onProgress, redirects: redirects - 1 })
          .then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`download failed (HTTP ${res.statusCode})`));
        return;
      }
      const total = Number(res.headers['content-length']) || 0;
      if (total > MAX_DOWNLOAD_BYTES) {
        res.resume();
        reject(new Error('file is larger than the 8 GiB safety limit'));
        return;
      }
      let received = 0;
      const out = fs.createWriteStream(dest);
      const fail = (err) => { out.destroy(); reject(err); };
      res.on('data', (c) => {
        received += c.length;
        if (received > MAX_DOWNLOAD_BYTES) {
          req.destroy(new Error('file is larger than the 8 GiB safety limit'));
          return;
        }
        if (onProgress) onProgress(received, total);
      });
      res.on('error', fail);
      out.on('error', fail);
      out.on('finish', () => resolve({ received, total: total || received, headers: res.headers }));
      res.pipe(out);
    });
    req.setTimeout(timeout, () => req.destroy(new Error('download timed out')));
    req.on('error', reject);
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
      const res = await httpsGet(url.toString(), {
        headers: { Accept: 'application/json' },
        validate: isAllowedGameBananaUrl,
      });
      if (res.status === 200) return JSON.parse(res.body.toString('utf8'));
      if (res.status < 500 && res.status !== 429) {
        throw new Error(`GameBanana returned HTTP ${res.status}`);
      }
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
      if (/HTTP 4/.test(err.message) && !/429/.test(err.message)) break;
    }
    await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
  }
  throw lastErr || new Error('request failed');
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
  return imgs
    .map((i) => `${i._sBaseUrl || ''}/${i._sFile || ''}`.replace(/([^:])\/{2,}/g, '$1/'))
    .filter((u) => isAllowedGameBananaUrl(u));
}

function numOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) && v !== undefined && v !== null && v !== '' ? n : null;
}

/**
 * GameBanana's Index/Search records carry likes + views but NOT download
 * counts (verified live 2026-12-19: _nDownloadCount is absent there, present
 * on ProfilePage / the _csvProperties endpoint). So downloads starts as null
 * — never a fake 0 — and enrichStats() fills in the real live number.
 */
function normalize(rec, model = 'Mod') {
  return {
    id: rec._idRow,
    model: rec._sModelName || model,
    name: rec._sName || 'Untitled',
    author: rec._aSubmitter?._sName || 'Unknown',
    downloads: numOrNull(rec._nDownloadCount),
    likes: numOrNull(rec._nLikeCount),
    views: numOrNull(rec._nViewCount),
    added: rec._tsDateAdded || 0,
    modified: rec._tsDateModified || rec._tsDateUpdated || rec._tsDateAdded || 0,
    images: previewImages(rec),
    engine: detectEngine(`${rec._sName || ''} ${(rec._aTags || []).join(' ')}`),
    official: isOfficial(rec),
    hasFiles: rec._bHasFiles !== false,
    url: isAllowedGameBananaUrl(rec._sProfileUrl)
      ? rec._sProfileUrl
      : `https://gamebanana.com/mods/${rec._idRow}`,
  };
}

function parseList(data, perPage) {
  if (!data) return { records: [], more: false, total: null };
  if (Array.isArray(data)) return { records: data, more: data.length >= perPage, total: null };
  const records = data._aRecords || [];
  const meta = data._aMetadata || {};
  const more = '_bIsComplete' in meta ? !meta._bIsComplete : records.length >= perPage;
  return { records, more, total: numOrNull(meta._nRecordCount) };
}

/** Run async fn over items with a small concurrency cap. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next; next += 1;
      out[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * Fill in REAL live download/like/view counts for a page of mods.
 * One tiny _csvProperties request per mod (the only endpoint that returns
 * _nDownloadCount), concurrency-capped, no caching — stats are always fresh
 * from GameBanana. A failed lookup leaves downloads null (UI shows "—"),
 * never a made-up zero.
 */
async function enrichStats(items) {
  await mapLimit(items, 8, async (item) => {
    if (!item.id || !['Mod', 'Tool', 'Sound'].includes(item.model)) return;
    try {
      const data = await gbGet(`${item.model}/${item.id}`, {
        _csvProperties: '_nDownloadCount,_nLikeCount,_nViewCount',
      }, 1);
      const d = numOrNull(data._nDownloadCount);
      const l = numOrNull(data._nLikeCount);
      const v = numOrNull(data._nViewCount);
      if (d !== null) item.downloads = d;
      if (l !== null) item.likes = l;
      if (v !== null) item.views = v;
      item.statsLive = d !== null;
    } catch (_) {
      item.statsLive = false;
    }
  });
  return items;
}

function applyMinDownloads(items, minDownloads) {
  const min = Number(minDownloads) || 0;
  if (!min) return items;
  // Unknown counts are kept (we can't prove they're below the bar).
  return items.filter((it) => it.downloads === null || it.downloads >= min);
}

function sortItems(items, sort) {
  const by = {
    downloads: (a, b) => (b.downloads ?? -1) - (a.downloads ?? -1),
    likes: (a, b) => (b.likes ?? -1) - (a.likes ?? -1),
    views: (a, b) => (b.views ?? -1) - (a.views ?? -1),
    new: (a, b) => b.added - a.added,
    updated: (a, b) => b.modified - a.modified,
    name: (a, b) => String(a.name).localeCompare(String(b.name)),
  }[sort];
  return by ? [...items].sort(by) : items;
}

// Only these aliases exist in GameBanana's API (verified live: LastUpdated /
// Alphabetical return HTTP 400 UNKNOWN_SORT). updated/name are sorted locally
// on the real dates/names of the fetched page.
const SORT_MAP = {
  best_match: 'Generic_MostDownloaded',
  downloads: 'Generic_MostDownloaded',
  likes: 'Generic_MostLiked',
  views: 'Generic_MostViewed',
  new: 'Generic_Newest',
  updated: 'Generic_Newest',
  name: 'Generic_MostDownloaded',
};

async function browse({ page = 1, perPage = 24, sort = 'downloads', minDownloads = 0 }) {
  const apiSort = SORT_MAP[sort] || SORT_MAP.downloads;
  const data = await gbGet('Mod/Index', {
    _nPerpage: perPage,
    _nPage: page,
    '_aFilters[Generic_Game]': FNF_GAME_ID,
    _sSort: apiSort,
  });
  const { records, more, total } = parseList(data, perPage);
  let items = records
    .filter((r) => (r._sModelName || 'Mod') === 'Mod')
    .map((r) => normalize(r));
  await enrichStats(items);
  items = applyMinDownloads(items, minDownloads);
  if (sort === 'updated' || sort === 'name') items = sortItems(items, sort);
  return { items, more, total, fetchedAt: Date.now() };
}

async function search({ query, page = 1, perPage = 24, sort = 'downloads', minDownloads = 0 }) {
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
      const { records, more } = parseList(data, perPage);
      return { items: records.map((r) => normalize(r, m)), more };
    } catch (_) { return { items: [], more: false }; }
  }));
  const seen = new Set();
  let items = [];
  for (const list of results) {
    for (const it of list.items) {
      const key = `${it.model}:${it.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(it);
    }
  }
  items = items.slice(0, perPage * 2);
  await enrichStats(items);
  items = applyMinDownloads(items, minDownloads);
  items = sortItems(items, SORT_MAP[sort] ? sort : 'downloads');
  return { items, more: results.some((r) => r.more), fetchedAt: Date.now() };
}

async function details(model, id) {
  const safeModel = ['Mod', 'Tool', 'Sound'].includes(model) ? model : 'Mod';
  const safeId = Number(id);
  if (!Number.isInteger(safeId) || safeId <= 0) throw new Error('bad mod id');
  const data = await gbGet(`${safeModel}/${safeId}/ProfilePage`);
  const files = (data._aFiles || [])
    .filter((f) => isAllowedGameBananaUrl(f._sDownloadUrl || `https://gamebanana.com/dl/${f._idRow}`))
    .map((f) => ({
      id: f._idRow,
      name: f._sFile || `${safeModel}-${safeId}.zip`,
      size: numOrNull(f._nFilesize) || 0,
      downloads: numOrNull(f._nDownloadCount),
      url: f._sDownloadUrl || `https://gamebanana.com/dl/${f._idRow}`,
      added: f._tsDateAdded || 0,
    }))
    .sort((a, b) => b.size - a.size);
  const text = String(data._sText || data._sDescription || '')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '');
  return {
    description: text.trim() || '(no description)',
    files,
    stats: {
      downloads: numOrNull(data._nDownloadCount),
      likes: numOrNull(data._nLikeCount),
      views: numOrNull(data._nViewCount),
    },
    author: data._aSubmitter?._sName || null,
    added: data._tsDateAdded || 0,
    modified: data._tsDateModified || data._tsDateUpdated || 0,
    fetchedAt: Date.now(),
  };
}

// ------------------------------------------------------------ update checker

function parseVersion(tag) {
  const m = String(tag || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (!m) return null;
  return { parts: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] || '' };
}

/** -1 / 0 / 1 semver compare (prerelease < release). Null if unparseable. */
function compareVersions(a, b) {
  const va = parseVersion(a);
  const vb = parseVersion(b);
  if (!va || !vb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (va.parts[i] !== vb.parts[i]) return va.parts[i] < vb.parts[i] ? -1 : 1;
  }
  if (va.pre === vb.pre) return 0;
  if (!va.pre) return 1;
  if (!vb.pre) return -1;
  return va.pre < vb.pre ? -1 : 1;
}

/** Pure response handling so tests can fixture every GitHub outcome. */
function interpretUpdateResponse(status, body, currentVersion) {
  if (status === 404) {
    return { state: 'no-release', currentVersion, message: 'No published release found on GitHub yet.' };
  }
  if (status === 403 || status === 429) {
    return { state: 'rate-limited', currentVersion, message: 'GitHub rate-limited the check. Try again in a bit.' };
  }
  if (status !== 200 || !body || typeof body !== 'object') {
    return { state: 'error', currentVersion, message: `GitHub returned HTTP ${status}.` };
  }
  const tag = String(body.tag_name || '');
  const latestVersion = tag.replace(/^v/, '');
  const cmp = compareVersions(latestVersion, currentVersion);
  if (cmp === null) {
    return { state: 'error', currentVersion, message: `Couldn't read the latest version tag (${tag || 'empty'}).` };
  }
  const url = typeof body.html_url === 'string' && body.html_url.startsWith('https://github.com/Makerxm800/FunkForge/')
    ? body.html_url
    : 'https://github.com/Makerxm800/FunkForge/releases';
  if (cmp > 0) {
    return {
      state: 'update-available', currentVersion, latestVersion, url,
      name: String(body.name || tag), publishedAt: body.published_at || null,
      message: `FunkForge ${latestVersion} is available (you have ${currentVersion}).`,
    };
  }
  return {
    state: 'up-to-date', currentVersion, latestVersion, url,
    message: cmp === 0
      ? `You're up to date — FunkForge ${currentVersion} is the latest release.`
      : `You're up to date — running ${currentVersion}, latest published release is ${latestVersion}.`,
  };
}

async function checkForUpdates(currentVersion = APP_VERSION) {
  try {
    const res = await httpsGet(GITHUB_LATEST, {
      timeout: 15000,
      headers: { Accept: 'application/vnd.github+json' },
      validate: (u) => {
        try { return new URL(u).hostname === 'api.github.com'; } catch (_) { return false; }
      },
    });
    let body = null;
    try { body = JSON.parse(res.body.toString('utf8')); } catch (_) { /* handled below */ }
    return interpretUpdateResponse(res.status, body, currentVersion);
  } catch (err) {
    return {
      state: 'offline', currentVersion,
      message: `Couldn't reach GitHub (${err.message}). Check your connection and try again.`,
    };
  }
}

// ------------------------------------------------------------------ archives

/**
 * Minimal dependency-free zip extractor (stored + deflate, no zip64),
 * hardened: entry/total-size caps, symlink entries skipped, absolute and
 * traversal names rejected, unsupported methods fail loudly instead of
 * silently producing a half-installed mod.
 */
async function extractZip(zipPath, dest) {
  const buf = await fsp.readFile(zipPath);
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 66000; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a valid zip (no EOCD)');

  const count = buf.readUInt16LE(eocd + 10);
  if (count > MAX_EXTRACT_ENTRIES) throw new Error('archive has too many files');
  let ptr = buf.readUInt32LE(eocd + 16);
  let totalOut = 0;

  await fsp.mkdir(dest, { recursive: true });

  for (let n = 0; n < count; n += 1) {
    if (ptr + 46 > buf.length || buf.readUInt32LE(ptr) !== 0x02014b50) {
      throw new Error('corrupt zip (bad central directory)');
    }
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const rawSize = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const extAttrs = buf.readUInt32LE(ptr + 38);
    const localOff = buf.readUInt32LE(ptr + 42);
    const name = buf.toString('utf8', ptr + 46, ptr + 46 + nameLen);
    ptr += 46 + nameLen + extraLen + commentLen;

    if (compSize === 0xffffffff || rawSize === 0xffffffff || localOff === 0xffffffff) {
      throw new Error('zip64 archives need the bundled 7-Zip extractor');
    }
    totalOut += rawSize;
    if (totalOut > MAX_EXTRACT_BYTES) throw new Error('archive expands beyond the safety limit');

    const unixMode = extAttrs >>> 16;
    if ((unixMode & 0o170000) === 0o120000) continue; // symlink: never create

    const cleanName = name.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^[a-zA-Z]:\//, '');
    // Skip macOS archive junk (__MACOSX/, .DS_Store, AppleDouble files).
    if (cleanName.startsWith('__MACOSX/') || /(^|\/)\._/.test(cleanName)
      || cleanName.endsWith('.DS_Store')) continue;
    const outPath = path.join(dest, cleanName);
    if (cleanName && !isPathInsideOrEqual(dest, outPath)) continue; // traversal guard
    if (!cleanName || cleanName === '.') continue;

    if (name.endsWith('/')) {
      await fsp.mkdir(outPath, { recursive: true });
      continue;
    }
    if (localOff + 30 > buf.length) throw new Error('corrupt zip (bad local header)');
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > buf.length) throw new Error('corrupt zip (truncated file data)');
    const data = buf.subarray(dataStart, dataStart + compSize);

    await fsp.mkdir(path.dirname(outPath), { recursive: true });
    let content;
    if (method === 8) content = zlib.inflateRawSync(data, { maxOutputLength: Math.min(MAX_EXTRACT_BYTES, 4 * 1024 * 1024 * 1024) });
    else if (method === 0) content = data;
    else throw new Error(`unsupported zip compression method ${method}`);
    if (content.length !== rawSize && rawSize !== 0) {
      // Some writers leave rawSize 0 in the central directory; only fail on
      // a definite mismatch.
      throw new Error('corrupt zip (size mismatch)');
    }
    await fsp.writeFile(outPath, content);
  }
  return dest;
}

function sevenZipPath() {
  try {
    // eslint-disable-next-line global-require
    const p = require('7zip-bin').path7za;
    // Inside a packaged app the binary lives in app.asar.unpacked.
    return p.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
  } catch (_) { return null; }
}

/** Extract .7z/.rar/.tar/.gz (and zip64) with the bundled 7-Zip binary. */
function extractWith7z(archivePath, dest) {
  return new Promise((resolve, reject) => {
    const bin = sevenZipPath();
    if (!bin || !fs.existsSync(bin)) {
      reject(new Error('this archive type needs 7-Zip, which is missing from this build'));
      return;
    }
    fs.mkdirSync(dest, { recursive: true });
    execFile(bin, ['x', '-y', '-bso0', '-bsp0', `-o${dest}`, archivePath],
      { timeout: 900000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`couldn't extract the archive (${String(stderr || err.message).trim().slice(0, 200)})`));
          return;
        }
        resolve(dest);
      });
  });
}

const ARCHIVE_EXTS = ['.zip', '.7z', '.rar', '.tar', '.gz', '.tgz', '.bz2', '.xz'];

function archiveKind(fileName, head) {
  const lower = String(fileName || '').toLowerCase();
  if (head && head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b) return 'zip';
  // 7z magic 37 7A BC AF, RAR magic 52 61 72 21 ("Rar!")
  if (head && head.length >= 4
    && ((head[0] === 0x37 && head[1] === 0x7a && head[2] === 0xbc && head[3] === 0xaf)
      || (head[0] === 0x52 && head[1] === 0x61 && head[2] === 0x72 && head[3] === 0x21))) return '7z';
  if (lower.endsWith('.zip')) return 'zip';
  for (const ext of ARCHIVE_EXTS.slice(1)) {
    if (lower.endsWith(ext)) return '7z';
  }
  return null;
}

async function extractArchive(archivePath, dest, fileName) {
  const fd = await fsp.open(archivePath, 'r');
  const head = Buffer.alloc(4);
  await fd.read(head, 0, 4, 0);
  await fd.close();
  const kind = archiveKind(fileName, head);
  if (kind === 'zip') {
    try { return await extractZip(archivePath, dest); } catch (err) {
      if (/zip64|unsupported zip/.test(err.message)) return extractWith7z(archivePath, dest);
      throw err;
    }
  }
  if (kind === '7z') return extractWith7z(archivePath, dest);
  return null; // not an archive
}

/** Strip one redundant wrapper folder (MyMod/MyMod/... -> MyMod/...). */
async function unwrapIfNeeded(dir) {
  let entries = await fsp.readdir(dir, { withFileTypes: true });
  entries = entries.filter((e) => !e.name.startsWith('.') && e.name !== '__MACOSX');
  if (entries.length !== 1 || !entries[0].isDirectory()) return dir;
  const inner = path.join(dir, entries[0].name);
  const tmp = `${dir}.unwrap-${crypto.randomBytes(4).toString('hex')}`;
  await fsp.rename(inner, tmp);
  try {
    for (const e of await fsp.readdir(tmp)) {
      await fsp.rename(path.join(tmp, e), path.join(dir, e));
    }
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
  return dir;
}

// ------------------------------------------------------------- local library

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);

async function dirSize(dir) {
  let total = 0;
  const walk = async (d, depth = 0) => {
    if (depth > 8) return;
    let entries;
    try { entries = await fsp.readdir(d, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p, depth + 1);
      else if (e.isFile()) {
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
    else if (e.isFile() && predicate(p, e.name)) out.push(p);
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
      findFiles(dir, (p, n) => /\.(exe|app|sh)$/i.test(n) && !/unins|crashpad|vcredist/i.test(n), 3),
      findFiles(dir, (p, n) => IMAGE_EXT.has(path.extname(n).toLowerCase()), 2),
    ]);
    let meta = {};
    try { meta = JSON.parse(await fsp.readFile(path.join(dir, META_FILE), 'utf8')); } catch (_) { /* none */ }
    imgs.sort();
    // Prefer the shallowest executable (the mod's own, not a nested tool).
    exes.sort((a, b) => a.split(path.sep).length - b.split(path.sep).length);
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
    });
  }
  mods.sort((a, b) => a.name.localeCompare(b.name));
  return {
    folder: root,
    mods,
    totalSize: mods.reduce((s, m) => s + (m.size || 0), 0),
    fetchedAt: Date.now(),
  };
}

// ----------------------------------------------------------------- downloads

const installJobs = new Map();

async function runInstall(job, { name, url, fileName, sourceId, sourceName }) {
  const cfg = loadConfig();
  const root = cfg.modsFolder;
  await fsp.mkdir(root, { recursive: true });
  ensureDirs();

  const safeName = String(name || 'mod')
    .replace(/[<>:"'/\\|?*\u0000-\u001f]/g, '_').trim().slice(0, 120) || 'mod';
  let target = path.join(root, safeName);
  let n = 1;
  while (fs.existsSync(target)) { n += 1; target = path.join(root, `${safeName} (${n})`); }

  const dlName = String(fileName || path.basename(new URL(url).pathname) || `${safeName}.zip`);
  const tmpFile = path.join(DIRS.cache, `dl-${crypto.randomBytes(6).toString('hex')}-${path.basename(dlName)}`);

  job.state = 'downloading';
  try {
    const { received, total } = await httpsDownloadToFile(url, tmpFile, {
      onProgress: (got, all) => {
        job.received = got;
        job.total = all;
        job.percent = all ? Math.min(100, Math.floor((got / all) * 100)) : null;
      },
    });
    job.received = received;
    job.total = total;
    job.percent = 100;
    if (!received) throw new Error('download was empty');

    job.state = 'extracting';
    const extracted = await extractArchive(tmpFile, target, dlName);
    if (extracted) {
      await unwrapIfNeeded(target);
    } else {
      // A bare file (e.g. a .json/.exe tool): drop it in its own folder.
      await fsp.mkdir(target, { recursive: true });
      await fsp.copyFile(tmpFile, path.join(target, path.basename(dlName)));
    }
  } catch (err) {
    // Never leave a half-installed folder behind.
    await fsp.rm(target, { recursive: true, force: true }).catch(() => {});
    throw err;
  } finally {
    await fsp.rm(tmpFile, { force: true }).catch(() => {});
  }

  await fsp.writeFile(path.join(target, META_FILE), JSON.stringify({
    installedAt: Date.now(), sourceId: sourceId ?? null, sourceName: sourceName ?? safeName,
  }, null, 2));

  logHistory('install', safeName, `installed to ${target}`);
  job.state = 'done';
  job.result = { ok: true, dir: target, name: safeName };
  return job.result;
}

function startInstall(body) {
  const id = crypto.randomBytes(8).toString('hex');
  const job = {
    id, state: 'queued', received: 0, total: 0, percent: null,
    result: null, error: null, startedAt: Date.now(),
  };
  installJobs.set(id, job);
  runInstall(job, body).catch((err) => {
    job.state = 'error';
    job.error = err.message;
  }).finally(() => {
    setTimeout(() => installJobs.delete(id), 10 * 60 * 1000).unref?.();
  });
  return job;
}

async function downloadInstall(body) {
  const job = startInstall(body);
  while (job.state !== 'done' && job.state !== 'error') {
    await new Promise((r) => setTimeout(r, 120));
  }
  if (job.state === 'error') throw new Error(job.error);
  return job.result;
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
    const res = await httpsGet(url, {
      timeout: 20000,
      maxBytes: MAX_IMAGE_BYTES,
      validate: (u) => {
        try {
          const parsed = new URL(u);
          return parsed.protocol === 'https:' && hostIs(parsed.hostname, 'gamebanana.com');
        } catch (_) { return false; }
      },
    });
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    const type = String(res.headers['content-type'] || '');
    if (type && !type.startsWith('image/')) throw new Error('not an image');
    try { await fsp.writeFile(file, res.body); } catch (_) { /* ignore */ }
    return { body: res.body, cached: false };
  })();
  inflight.set(url, p);
  try { return await p; } finally { inflight.delete(url); }
}

// ------------------------------------------------------------------- routing

const { CURATED_TOOLS } = require('./tools');

async function curatedTools() {
  const items = await mapLimit(CURATED_TOOLS, 4, async (tool) => {
    const base = { ...tool, curated: true, installed: false };
    if (tool.action === 'install') {
      try {
        const data = await gbGet(`${tool.model}/${tool.id}/ProfilePage`);
        return {
          ...base,
          name: tool.name,
          author: data._aSubmitter?._sName || 'Unknown',
          downloads: numOrNull(data._nDownloadCount),
          likes: numOrNull(data._nLikeCount),
          views: numOrNull(data._nViewCount),
          version: data._sVersion || null,
          images: previewImages(data),
          added: data._tsDateAdded || 0,
          modified: data._tsDateModified || data._tsDateUpdated || 0,
          engine: tool.name.replace(' Engine', ''),
          official: false,
          url: tool.pageUrl,
          statsLive: true,
        };
      } catch (err) {
        return {
          ...base, author: '', downloads: null, likes: null, views: null,
          version: null, images: [], url: tool.pageUrl, statsLive: false,
          statsError: err.message,
        };
      }
    }
    // Official-page entry: version comes live from GitHub when reachable.
    let version = null;
    if (tool.githubRepo) {
      try {
        const res = await httpsGet(
          `https://api.github.com/repos/${tool.githubRepo}/releases/latest`,
          {
            timeout: 10000,
            headers: { Accept: 'application/vnd.github+json' },
            validate: (u) => { try { return new URL(u).hostname === 'api.github.com'; } catch (_) { return false; } },
          },
        );
        if (res.status === 200) {
          const body = JSON.parse(res.body.toString('utf8'));
          version = String(body.tag_name || '').replace(/^v/, '') || null;
        }
      } catch (_) { /* version stays unknown, never guessed */ }
    }
    return {
      ...base, author: 'The Funkin’ Crew', downloads: null, likes: null,
      views: null, version, images: [], url: tool.pageUrl, statsLive: !!version,
    };
  });
  return { items, fetchedAt: Date.now() };
}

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

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; "
    + "style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; "
    + "font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
};

function serveStatic(res, filePath, token) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain', ...SECURITY_HEADERS });
      res.end('Not found');
      return;
    }
    let body = data;
    if (token && path.basename(filePath) === 'index.html') {
      body = Buffer.from(data.toString('utf8')
        .replace('</head>', `<meta name="ff-token" content="${token}"></head>`));
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Content-Length': body.length,
      'Cache-Control': 'no-cache',
      ...SECURITY_HEADERS,
    });
    res.end(body);
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 2e6) { reject(new Error('body too large')); req.destroy(); }
    });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (_) { resolve({}); }
    });
    req.on('error', reject);
  });
}

async function handleApi(req, res, url) {
  const pathname = url.pathname;
  const q = url.searchParams;

  try {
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
        arch: process.arch,
        electron: inElectron,
        config: cfg,
        canOpenFolder: inElectron,
        homeDir: os.homedir(),
      });
    }

    if (pathname === '/api/config' && req.method === 'GET') {
      return sendJson(res, 200, loadConfig());
    }

    if (pathname === '/api/config' && req.method === 'POST') {
      const patch = await readBody(req);
      const next = saveConfig({ ...loadConfig(), ...patch });
      if (patch.modsFolder) {
        try { await fsp.mkdir(next.modsFolder, { recursive: true }); } catch (_) { /* ignore */ }
      }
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
      const cfg = loadConfig();
      const data = await browse({
        page: Math.max(1, Number(q.get('page') || 1) || 1),
        perPage: Math.min(48, Math.max(12, Number(q.get('perPage') || cfg.perPage) || 24)),
        sort: q.get('sort') || 'downloads',
        minDownloads: cfg.minDownloads,
      });
      return sendJson(res, 200, data);
    }

    if (pathname === '/api/search') {
      const cfg = loadConfig();
      const query = (q.get('q') || '').slice(0, 200);
      if (!query.trim()) return sendJson(res, 200, { items: [], more: false, fetchedAt: Date.now() });
      const data = await search({
        query,
        page: Math.max(1, Number(q.get('page') || 1) || 1),
        perPage: Math.min(48, Math.max(12, Number(q.get('perPage') || cfg.perPage) || 24)),
        sort: q.get('sort') || 'downloads',
        minDownloads: cfg.minDownloads,
      });
      return sendJson(res, 200, data);
    }

    if (pathname === '/api/tools') {
      return sendJson(res, 200, await curatedTools());
    }

    if (pathname.startsWith('/api/details/')) {
      const [, , , model, id] = pathname.split('/');
      return sendJson(res, 200, await details(model, id));
    }

    if (pathname === '/api/update-check') {
      return sendJson(res, 200, await checkForUpdates());
    }

    if (pathname === '/api/local') {
      return sendJson(res, 200, await scanLocalMods());
    }

    if (pathname === '/api/install/start' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.url || !isAllowedGameBananaUrl(body.url)) {
        return sendJson(res, 400, { error: 'download URL must be a GameBanana HTTPS link' });
      }
      const job = startInstall(body);
      return sendJson(res, 202, { id: job.id, state: job.state });
    }

    if (pathname.startsWith('/api/install/') && req.method === 'GET') {
      const job = installJobs.get(pathname.split('/')[3]);
      if (!job) return sendJson(res, 404, { error: 'unknown install job' });
      return sendJson(res, 200, {
        id: job.id, state: job.state, received: job.received, total: job.total,
        percent: job.percent, result: job.result, error: job.error,
      });
    }

    if (pathname === '/api/install' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.url || !isAllowedGameBananaUrl(body.url)) {
        return sendJson(res, 400, { error: 'download URL must be a GameBanana HTTPS link' });
      }
      return sendJson(res, 200, await downloadInstall(body));
    }

    if (pathname === '/api/uninstall' && req.method === 'POST') {
      const { dir } = await readBody(req);
      const root = path.resolve(loadConfig().modsFolder);
      const target = path.resolve(dir || '');
      if (!dir || !isPathInside(root, target)) {
        return sendJson(res, 400, { error: 'refusing to delete outside the mods folder' });
      }
      await fsp.rm(target, { recursive: true, force: true });
      logHistory('uninstall', path.basename(target), target);
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/launch' && req.method === 'POST') {
      const { exe } = await readBody(req);
      const cfg = loadConfig();
      const target = path.resolve(exe || '');
      const allowed = exe && fs.existsSync(target)
        && (isPathInside(cfg.modsFolder, target)
          || (cfg.gameExe && target === path.resolve(cfg.gameExe)));
      if (!allowed) {
        return sendJson(res, 400, { error: 'can only launch executables inside your mods folder' });
      }
      const child = spawn(target, [], {
        cwd: path.dirname(target), detached: true, stdio: 'ignore',
      });
      child.on('error', () => {});
      child.unref();
      logHistory('launch', path.basename(target), target);
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/open-folder' && req.method === 'POST') {
      if (!inElectron) return sendJson(res, 200, { ok: false, reason: 'not available in browser mode' });
      const dir = loadConfig().modsFolder;
      await fsp.mkdir(dir, { recursive: true }).catch(() => {});
      const err = await electron.shell.openPath(dir);
      return sendJson(res, 200, { ok: !err, error: err || null });
    }

    if (pathname === '/api/img') {
      const target = q.get('url');
      if (!target || !isAllowedGameBananaUrl(target)) {
        return sendJson(res, 400, { error: 'bad url' });
      }
      const { body, cached } = await fetchImage(target);
      res.writeHead(200, {
        'Content-Type': 'image/*',
        'Content-Length': body.length,
        'Cache-Control': 'public, max-age=86400',
        'X-FF-Cache': cached ? 'hit' : 'miss',
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end(body);
    }

    if (pathname === '/api/local-img') {
      const file = q.get('path');
      const root = path.resolve(loadConfig().modsFolder);
      const target = path.resolve(file || '');
      if (!file || !isPathInside(root, target)
        || !IMAGE_EXT.has(path.extname(target).toLowerCase())) {
        return sendJson(res, 400, { error: 'outside mods folder' });
      }
      const data = await fsp.readFile(target);
      res.writeHead(200, {
        'Content-Type': 'image/*', 'Content-Length': data.length,
        'X-Content-Type-Options': 'nosniff',
      });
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
  const token = crypto.randomBytes(24).toString('hex');

  const server = http.createServer((req, res) => {
    const hostHeader = String(req.headers.host || '');
    if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(hostHeader)) {
      res.writeHead(403); return res.end('forbidden host');
    }
    const url = new URL(req.url, `http://${hostHeader}`);

    if (url.pathname.startsWith('/api/')) {
      // Per-launch token: only our own page (which receives it in a meta tag)
      // can call the API. No CORS headers are emitted at all.
      const supplied = req.headers['x-ff-token'] || url.searchParams.get('token') || '';
      const ok = supplied.length === token.length
        && crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(token));
      if (!ok) return sendJson(res, 401, { error: 'unauthorized' });
      return handleApi(req, res, url);
    }

    if (url.pathname.startsWith('/assets/')) {
      const rel = decodeURIComponent(url.pathname.slice(8));
      const filePath = path.join(ASSETS_DIR, rel);
      if (!isPathInsideOrEqual(ASSETS_DIR, filePath)) {
        res.writeHead(403); return res.end('forbidden');
      }
      return serveStatic(res, filePath);
    }

    let rel = decodeURIComponent(url.pathname);
    if (rel === '/' || rel === '') rel = '/index.html';
    const filePath = path.join(rendererDir, rel);
    if (!isPathInsideOrEqual(rendererDir, filePath)) {
      res.writeHead(403); return res.end('forbidden');
    }
    return serveStatic(res, filePath, token);
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, host, () => {
      const actual = server.address().port;
      resolve({ server, port: actual, token, url: `http://127.0.0.1:${actual}/` });
    });
  });
}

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
  }).then(({ port: p }) => {
    console.log(`[FunkForge] server ready at http://${host}:${p}/`);
  }).catch((err) => {
    console.error('[FunkForge] failed to start:', err);
    process.exit(1);
  });
}

module.exports = {
  startServer, loadConfig, saveConfig, sanitizeConfig, DIRS, dataDir,
  logHistory, scanLocalMods, normalize, detectEngine, enrichStats,
  applyMinDownloads, sortItems, compareVersions, parseVersion,
  interpretUpdateResponse, checkForUpdates, isAllowedGameBananaUrl,
  isPathInside, extractZip, extractArchive, archiveKind, curatedTools,
  APP_VERSION,
};
