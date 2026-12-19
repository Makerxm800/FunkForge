/* ==========================================================================
   FunkForge (Beta) — renderer
   Plain browser JS. Runs unchanged inside Electron and in a normal browser;
   OS-specific features light up only when `window.ff` (the preload bridge)
   is present.
   ========================================================================== */
'use strict';

const DESKTOP = typeof window.ff !== 'undefined';

const TOKEN = document.querySelector('meta[name="ff-token"]')?.content || '';
const withToken = (path) => `${path}${path.includes('?') ? '&' : '?'}token=${encodeURIComponent(TOKEN)}`;

const state = {
  view: 'discover',
  loadSeq: 0,
  fetchedAt: null,
  updateUrl: null,
  layout: 'grid',
  items: [],
  page: 1,
  more: true,
  loading: false,
  query: '',
  sort: 'downloads',
  installed: [],
  installedNames: new Set(),
  config: null,
  meta: null,
  selected: null,
  selectedFile: null,
  selectedImages: [],
  imgIndex: 0,
};


/* ------------------------------------------------------------- SVG icons
   One consistent inline set: 24px grid, currentColor, 1.9 stroke.
   No emoji as UI icons; the FunkForge logo itself is untouched. */
const ICON_PATHS = {
  download: '<path d="M12 3v12"/><path d="M6.5 10.5L12 16l5.5-5.5"/><path d="M4 20h16"/>',
  heart: '<path d="M12 20.5s-7.5-4.6-9.3-9A5.2 5.2 0 0112 6.4a5.2 5.2 0 019.3 5.1c-1.8 4.4-9.3 9-9.3 9z"/>',
  eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4.5 20.5a7.5 7.5 0 0115 0"/>',
  package: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z"/><path d="M4 7.5l8 4.5 8-4.5"/><path d="M12 12v9"/>',
  play: '<path d="M7 4.5l13 7.5-13 7.5z"/>',
  trash: '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/>',
  folder: '<path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z"/>',
  calendar: '<rect x="3.5" y="5" width="17" height="16" rx="2.5"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
  tag: '<path d="M3.5 3.5H12L20.5 12a2 2 0 010 2.8l-5.7 5.7a2 2 0 01-2.8 0L3.5 12z"/><circle cx="8" cy="8" r="1.6"/>',
  star: '<path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8L3.5 9.7l5.9-.9z"/>',
  check: '<path d="M20 6L9 17l-5-5"/>',
  gear: '<circle cx="12" cy="12" r="3.2"/><path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1"/>',
  external: '<path d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6"/><path d="M15 3h6v6"/><path d="M10 14L21 3"/>',
  refresh: '<path d="M21 12a9 9 0 11-2.6-6.4"/><path d="M21 3v6h-6"/>',
  warn: '<path d="M12 3.5L22 20H2z"/><path d="M12 10v4.5"/><circle cx="12" cy="17.2" r=".4" fill="currentColor"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><circle cx="12" cy="8" r=".4" fill="currentColor"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/>',
  wrench: '<path d="M14.7 6.3a4.5 4.5 0 00-6 6L3 18l3 3 5.7-5.7a4.5 4.5 0 006-6L14 13l-3-3 3.7-3.7z"/>',
  mic: '<rect x="9" y="2.5" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0013 0"/><path d="M12 17.5V21"/>',
};
const icon = (name, cls = 'ico') =>
  `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" `
  + `stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">`
  + `${ICON_PATHS[name] || ''}</svg>`;

/* ------------------------------------------------------------------ helpers */
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const esc = (s) => String(s ?? '').replace(/[&<>"']/g,
  (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const fmtNum = (n) => {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  const v = Number(n);
  if (v >= 1e6) return `${(v / 1e6).toFixed(1).replace(/\.0$/, '')}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1).replace(/\.0$/, '')}k`;
  return String(v);
};
const exactNum = (n) => (n === null || n === undefined
  ? 'unknown' : Number(n).toLocaleString());
const statHtml = (iconName, value, label) =>
  `<span class="stat" title="${label}: ${exactNum(value)} (live from GameBanana)">${icon(iconName)} ${fmtNum(value)}</span>`;

const fmtSize = (b) => {
  const n = Number(b) || 0;
  if (!n) return '';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0; let v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${u[i]}`;
};

const fmtDate = (ts) => {
  const t = Number(ts);
  if (!t) return '';
  return new Date(t * 1000).toLocaleDateString(undefined,
    { year: 'numeric', month: 'short', day: 'numeric' });
};

const initials = (s) => String(s || '?')
  .replace(/[^\p{L}\p{N} ]/gu, ' ')
  .split(/\s+/).filter(Boolean).slice(0, 2)
  .map((w) => w[0].toUpperCase()).join('') || '?';

/** "Today" / "Yesterday" / "12 Mar" */
function dayLabel(ms) {
  const d = new Date(ms);
  const today = new Date();
  const startOf = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((startOf(today) - startOf(d)) / 86400000);
  if (diffDays === 0) return 'Today';
  if (diffDays === 1) return 'Yesterday';
  if (diffDays < 7) return `${diffDays} days ago`;
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function clockTime(ms) {
  return new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

function setStatus(text) { $('#status').textContent = text; }

function setConn(kind, label) {
  const el = $('#conn');
  el.className = `conn ${kind}`;
  el.querySelector('span').textContent = label;
}

/* -------------------------------------------------------------------- toasts */
function toast(msg, kind = 'info', ms = 3600) {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  const iconName = kind === 'ok' ? 'check' : kind === 'err' ? 'warn' : 'info';
  el.innerHTML = `<span class="toast-ico">${icon(iconName)}</span><span>${esc(msg)}</span>`;
  $('#toasts').appendChild(el);
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 300);
  }, ms);
}

/* ----------------------------------------------------------------------- api */
async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      'x-ff-token': TOKEN,
      ...(opts.headers || {}),
    },
  });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch (_) { data = { error: text }; }
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.offline = !!data.offline;
    throw err;
  }
  return data;
}

const apiPost = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body || {}) });

/* ------------------------------------------------------------------ theming */
const THEMES = [
  { id: 'midnight', label: 'Midnight', swatch: 'linear-gradient(135deg,#0b0c12 55%,#7c5cff)' },
  { id: 'dark', label: 'Dark', swatch: 'linear-gradient(135deg,#0e0f14 55%,#3a3f52)' },
  { id: 'light', label: 'Light', swatch: 'linear-gradient(135deg,#f5f6fa 55%,#6c4cf5)' },
  { id: 'ocean', label: 'Ocean', swatch: 'linear-gradient(135deg,#05202f 55%,#0ea5e9)' },
  { id: 'sunset', label: 'Sunset', swatch: 'linear-gradient(135deg,#2a0d1f 55%,#ec4899)' },
  { id: 'forest', label: 'Forest', swatch: 'linear-gradient(135deg,#061711 55%,#10b981)' },
  { id: 'rosegold', label: 'Rosegold', swatch: 'linear-gradient(135deg,#210e15 55%,#f472b6)' },
];
let pendingTheme = 'midnight';

function renderThemePicker(selected) {
  pendingTheme = selected || 'midnight';
  const grid = $('#themeGrid');
  if (!grid) return;
  grid.innerHTML = THEMES.map((t) => `
    <button type="button" class="theme-swatch ${t.id === pendingTheme ? 'is-selected' : ''}"
            data-theme="${t.id}" aria-pressed="${t.id === pendingTheme}"
            title="${t.label} theme">
      <span class="theme-swatch-chip" style="background:${t.swatch}">
        ${icon('check', 'ico theme-check')}
      </span>
      <span class="theme-swatch-label">${t.label}</span>
    </button>`).join('');
  grid.querySelectorAll('.theme-swatch').forEach((btn) => {
    btn.addEventListener('click', () => {
      pendingTheme = btn.dataset.theme;
      applyTheme(pendingTheme);
      renderThemePicker(pendingTheme);
    });
  });
}

function applyTheme(name) {
  const root = document.documentElement;
  // Smooth cross-fade: briefly let transitions run on the colour change.
  root.classList.add('theming');
  root.dataset.theme = name || 'midnight';
  clearTimeout(applyTheme._t);
  applyTheme._t = setTimeout(() => root.classList.remove('theming'), 500);
}

function applyLayout(mode) {
  state.layout = mode;
  $('#grid').classList.toggle('list-view', mode === 'list');
  $$('#viewToggle button, #setViewToggle button').forEach((b) => {
    if (b.dataset.view === mode) b.classList.add('is-active');
    else b.classList.remove('is-active');
  });
}

/* --------------------------------------------------------- nav tab indicator */
function moveNavIndicator() {
  const active = $('.nav-item.is-active');
  const ind = $('#navIndicator');
  if (!active || !ind) { if (ind) ind.classList.remove('on'); return; }
  ind.style.height = `${active.offsetHeight}px`;
  ind.style.width = `${active.offsetWidth}px`;
  ind.style.transform = `translate(${active.offsetLeft}px, ${active.offsetTop}px)`;
  ind.classList.add('on');
}

/* ------------------------------------------------------------------- modal
   Kept visible during the close transition, then hidden, so closing animates
   instead of snapping away. */
let modalCloseTimer = null;

function openModal() {
  clearTimeout(modalCloseTimer);
  const m = $('#modal');
  m.hidden = false;
  requestAnimationFrame(() => m.classList.add('show'));
  $('#modalClose').focus();
}

function closeModal() {
  const m = $('#modal');
  if (m.hidden) return;
  m.classList.remove('show');
  clearTimeout(modalCloseTimer);
  modalCloseTimer = setTimeout(() => { m.hidden = true; }, 240);
  state.selected = null;
}

/* ---------------------------------------------------------------- connection */
async function checkHealth() {
  try {
    await api('/api/health');
    setConn('ok', 'Online');
    return true;
  } catch (_) {
    setConn('err', 'Backend offline');
    return false;
  }
}

/* ------------------------------------------------------------------- render */
function cardHtml(item, index) {
  const isLocal = !!item.local;
  const img = isLocal
    ? (item.preview ? withToken(`/api/local-img?path=${encodeURIComponent(item.preview)}`) : '')
    : (item.images && item.images[0]
      ? withToken(`/api/img?url=${encodeURIComponent(item.images[0])}`) : '');

  const badges = [];
  if (item.curated) badges.push(`<span class="badge badge-curated">${esc(item.category)}</span>`);
  if (item.version) badges.push(`<span class="badge badge-version">v${esc(item.version)}</span>`);
  if (item.model && item.model !== 'Mod' && !item.curated) badges.push(`<span class="badge badge-type">${esc(item.model)}</span>`);
  if (item.engine && !item.curated) badges.push(`<span class="badge badge-engine">${icon('gear')} ${esc(String(item.engine).replace(' Engine', ''))}</span>`);
  if (isLocal && item.size) badges.push(`<span class="badge badge-size">${fmtSize(item.size)}</span>`);

  const meta = isLocal
    ? `<span class="author">${esc(item.name)}</span><span>${icon('package')} ${fmtSize(item.size)}</span>`
    : `<span class="author">${icon('user')} ${esc(item.author)}</span>`
      + statHtml('download', item.downloads, 'Downloads')
      + statHtml('heart', item.likes, 'Likes')
      + statHtml('eye', item.views, 'Views');

  // Stagger the entrance, but cap it so late cards don't crawl in.
  const delay = Math.min(index, 14) * 28;

  return `
    <article class="card" tabindex="0" role="button" aria-label="${esc(item.name)}" style="--d:${delay}ms"
             data-id="${esc(isLocal ? item.dir : item.id)}" data-local="${isLocal ? 1 : 0}">
      <div class="card-img-wrap">
        ${img
          ? `<img class="card-img" loading="lazy" src="${esc(img)}" alt="">`
          : ''}
        <div class="card-img-fallback" aria-hidden="true">${esc(initials(item.name))}</div>
        ${item.official ? `<span class="card-official">${icon('star')} OFFICIAL</span>` : ''}
        ${(isLocal || item.installed) ? `<span class="card-installed">${icon('check')} INSTALLED</span>` : ''}
      </div>
      <div class="card-body">
        <div class="card-title">${esc(item.name)}</div>
        ${item.blurb ? `<div class="card-blurb">${esc(item.blurb)}</div>` : ''}
        <div class="card-meta">${meta}</div>
        <div class="card-badges">${badges.join('')}</div>
      </div>
    </article>`;
}

function renderItems() {
  const grid = $('#grid');
  grid.innerHTML = state.items.map(cardHtml).join('');
  grid.querySelectorAll('.card-img').forEach((img) => {
    const done = () => img.classList.add('loaded');
    const fail = () => {
      img.style.display = 'none';
      const fb = img.nextElementSibling;
      if (fb) fb.style.display = 'grid';
    };
    if (img.complete && img.naturalWidth) done();
    else { img.addEventListener('load', done); img.addEventListener('error', fail); }
  });

  const empty = !state.items.length;
  $('#empty').hidden = !empty;
  if (empty) {
    $('#emptyArt').innerHTML = icon(state.view === 'installed' ? 'package' : 'mic', 'ico ico-xl');
    $('#emptyTitle').textContent = state.view === 'installed'
      ? 'No mods installed yet'
      : (state.query ? `No results for “${state.query}”` : 'Nothing to show');
    $('#emptyText').textContent = state.view === 'installed'
      ? 'Install something from Discover, or drop a mod folder into your mods folder.'
      : (state.query ? 'Try a different search term.' : 'Check your connection and try again.');
  }
  const totalSize = state.view === 'installed'
    ? state.items.reduce((sum, m) => sum + (m.size || 0), 0) : 0;
  $('#resultsCount').textContent = state.view === 'tools'
    ? `${state.items.length} curated engines & tools`
    : `${state.items.length} ${state.view === 'installed' ? 'installed' : 'result'}${state.items.length === 1 ? '' : 's'}`
      + (totalSize ? ` · ${fmtSize(totalSize)} total` : '');
  $('#statsNote').textContent = (state.view === 'discover' || state.view === 'tools') && state.fetchedAt
    ? `● Live stats · updated ${clockTime(state.fetchedAt)}`
    : '';
  $('#loadMore').hidden = state.view !== 'discover' || !state.more || empty;
}

function showSkeletons(on) {
  const wrap = $('#skeletons');
  if (!on) { wrap.innerHTML = ''; wrap.hidden = true; return; }
  wrap.hidden = false;
  wrap.innerHTML = Array.from({ length: 8 }, () => `
    <div class="skel"><div class="skel-img"></div>
      <div class="skel-line"></div><div class="skel-line short"></div></div>`).join('');
}

/* ------------------------------------------------------------------ loading */
async function loadDiscover(reset = true) {
  const seq = ++state.loadSeq;
  state.loading = true;
  if (reset) { state.page = 1; showSkeletons(true); $('#empty').hidden = true; }
  setStatus(state.query ? `Searching for “${state.query}”…` : 'Browsing mods…');
  setConn('loading', 'Loading…');

  try {
    const q = state.query
      ? `/api/search?q=${encodeURIComponent(state.query)}&page=${state.page}&sort=${state.sort}`
      : `/api/browse?page=${state.page}&sort=${state.sort}`;
    const data = await api(q);
    if (seq !== state.loadSeq) return; // a newer load superseded this one
    const fresh = (data.items || []).map((it) => ({
      ...it,
      installed: state.installedNames.has(String(it.name).toLowerCase().trim()),
    }));
    if (reset) state.items = fresh;
    else {
      const seen = new Set(state.items.map((it) => `${it.model}:${it.id}`));
      state.items = state.items.concat(fresh.filter((it) => !seen.has(`${it.model}:${it.id}`)));
    }
    state.more = !!data.more;
    state.fetchedAt = data.fetchedAt || Date.now();
    showSkeletons(false);
    renderItems();
    setStatus(state.query ? `Found ${state.items.length} results` : `Loaded ${state.items.length} mods`);
    setConn('ok', 'Online');
  } catch (err) {
    if (seq !== state.loadSeq) return;
    showSkeletons(false);
    if (reset) state.items = [];
    renderItems();
    setConn('err', 'GameBanana unreachable');
    setStatus(`Couldn't reach GameBanana: ${err.message}`);
    if (reset) toast(`Couldn't load mods: ${err.message}`, 'err', 5200);
  } finally {
    if (seq === state.loadSeq) state.loading = false;
  }
}

async function loadTools() {
  const seq = ++state.loadSeq;
  state.loading = true;
  showSkeletons(true);
  $('#empty').hidden = true;
  setStatus('Loading engines & tools…');
  setConn('loading', 'Loading…');
  try {
    const data = await api('/api/tools');
    if (seq !== state.loadSeq) return;
    state.items = (data.items || []).map((it) => ({
      ...it,
      installed: state.installedNames.has(String(it.name).toLowerCase().trim()),
    }));
    state.more = false;
    state.fetchedAt = data.fetchedAt || Date.now();
    showSkeletons(false);
    renderItems();
    setStatus(`${state.items.length} curated engines & tools`);
    setConn('ok', 'Online');
  } catch (err) {
    if (seq !== state.loadSeq) return;
    showSkeletons(false);
    state.items = [];
    renderItems();
    setConn('err', 'GameBanana unreachable');
    setStatus(`Couldn't load tools: ${err.message}`);
  } finally {
    if (seq === state.loadSeq) state.loading = false;
  }
}

async function loadInstalled() {
  const seq = ++state.loadSeq;
  showSkeletons(true);
  $('#empty').hidden = true;
  try {
    const data = await api('/api/local');
    if (seq !== state.loadSeq) return;
    state.installed = data.mods || [];
    state.installedNames = new Set(state.installed.map((m) => String(m.name).toLowerCase().trim()));
    state.items = state.installed.map((m) => ({ ...m, local: true }));
    showSkeletons(false);
    renderItems();
    setStatus(`${state.installed.length} mod(s) in ${displayPath(data.folder)}`);
    setConn('ok', 'Online');
  } catch (err) {
    if (seq !== state.loadSeq) return;
    showSkeletons(false);
    state.items = [];
    renderItems();
    setStatus(`Couldn't read the mods folder: ${err.message}`);
    setConn('err', 'Backend offline');
  }
}

/* ------------------------------------------------------------------ history
   Grouped by day on a timeline, newest day first. */
const HISTORY_ICONS = {
  install: 'download', uninstall: 'trash', launch: 'play', settings: 'gear',
};

async function loadHistory() {
  const box = $('#historyList');
  let entries;
  try {
    entries = await api('/api/history');
  } catch (_) {
    box.innerHTML = `<div class="empty"><div class="empty-art">${icon('warn', 'ico ico-xl')}</div><h3>Couldn’t load history</h3></div>`;
    return;
  }
  if (!entries.length) {
    box.innerHTML = `<div class="empty">
      <div class="empty-art">${icon('clock', 'ico ico-xl')}</div>
      <h3>No activity yet</h3>
      <p>Things you install, launch or change show up here.</p></div>`;
    return;
  }

  const days = new Map();
  for (const e of entries) {
    const key = dayLabel(e.ts);
    if (!days.has(key)) days.set(key, []);
    days.get(key).push(e);
  }

  box.innerHTML = Array.from(days.entries()).map(([day, list], di) => `
    <div class="timeline-day" style="animation-delay:${Math.min(di, 6) * 50}ms">
      <div class="timeline-day-label">${esc(day)}</div>
      <div class="timeline-items">
        ${list.map((e) => `
          <div class="history-item">
            <div class="history-icon k-${esc(e.kind || 'other')}">${icon(HISTORY_ICONS[e.kind] || 'clock')}</div>
            <div class="history-main">
              <strong>${esc(e.name)}</strong>
              ${e.detail ? `<small>${esc(e.detail)}</small>` : ''}
            </div>
            <div class="history-time">${clockTime(e.ts)}</div>
          </div>`).join('')}
      </div>
    </div>`).join('');
}

/* ------------------------------------------------------------------- detail */
async function openDetail(item) {
  state.selected = item;
  state.selectedFile = null;
  state.imgIndex = 0;
  $('#installProgress').textContent = '';

  if (item.local) {
    $('#modalTitle').textContent = item.name;
    $('#modalBadges').innerHTML = [
      `<span class="badge badge-installed">${icon('check')} Installed</span>`,
      item.engine ? `<span class="badge badge-engine">${icon('gear')} ${esc(item.engine)}</span>` : '',
      item.size ? `<span class="badge badge-size">${fmtSize(item.size)}</span>` : '',
    ].join('');
    $('#modalMeta').innerHTML = `<span>${icon('folder')} ${esc(item.dir)}</span>`;
    $('#modalDesc').textContent = item.exe
      ? 'An executable was found in this mod folder, so you can launch it directly.'
      : 'No executable detected in this folder.';
    $('#modalFiles').hidden = true;
    state.selectedImages = item.preview ? [withToken(`/api/local-img?path=${encodeURIComponent(item.preview)}`)] : [];
    const btn = $('#installBtn');
    btn.innerHTML = item.exe ? `${icon('play')} Launch` : `${icon('folder')} Installed`;
    btn.className = 'btn btn-primary';
    btn.disabled = !item.exe;
    $('#uninstallBtn').hidden = false;
    $('#openPageBtn').hidden = true;
    updateGallery();
    openModal();
    return;
  }

  $('#modalTitle').textContent = item.name;
  $('#modalBadges').innerHTML = [
    item.official ? `<span class="badge badge-official">${icon('star')} Official</span>` : '',
    item.installed ? `<span class="badge badge-installed">${icon('check')} Installed</span>` : '',
    item.engine ? `<span class="badge badge-engine">${icon('gear')} ${esc(item.engine)}</span>` : '',
    item.model && item.model !== 'Mod' ? `<span class="badge badge-type">${esc(item.model)}</span>` : '',
  ].join('');
  const renderMeta = (it) => {
    $('#modalMeta').innerHTML = `
    <span>${icon('user')} ${esc(it.author)}</span>
    ${statHtml('download', it.downloads, 'Downloads')}
    ${statHtml('heart', it.likes, 'Likes')}
    ${statHtml('eye', it.views, 'Views')}
    ${it.version ? `<span>${icon('tag')} v${esc(it.version)}</span>` : ''}
    ${it.added ? `<span>${icon('calendar')} ${fmtDate(it.added)}</span>` : ''}`;
  };
  renderMeta(item);
  $('#modalDesc').textContent = item.blurb || 'Loading description…';
  state.selectedImages = (item.images || []).map((u) => withToken(`/api/img?url=${encodeURIComponent(u)}`));
  const btn = $('#installBtn');
  $('#uninstallBtn').hidden = true;
  if (item.action === 'official-page') {
    btn.innerHTML = `${icon('external')} Get it on the official page`;
    btn.className = 'btn btn-primary';
    btn.disabled = false;
    $('#openPageBtn').hidden = true;
    $('#modalFiles').hidden = true;
    updateGallery();
    openModal();
    return;
  }
  btn.innerHTML = item.installed ? `${icon('check')} Installed — install again` : `${icon('download')} Install`;
  btn.className = 'btn btn-primary';
  btn.disabled = true;
  $('#openPageBtn').hidden = false;
  $('#openPageBtn').textContent = 'View on GameBanana';
  updateGallery();
  openModal();

  try {
    const data = await api(`/api/details/${encodeURIComponent(item.model || 'Mod')}/${item.id}`);
    if (state.selected !== item) return;
    if (data.stats) {
      item.downloads = data.stats.downloads;
      item.likes = data.stats.likes;
      item.views = data.stats.views;
      renderMeta(item);
      renderItems();
    }
    $('#modalDesc').textContent = item.blurb
      ? `${item.blurb}\n\n${data.description || ''}`.trim()
      : (data.description || '(no description)');
    const files = data.files || [];
    if (files.length) {
      const platform = state.meta?.platform || '';
      const platKey = platform === 'win32' ? /win/i : platform === 'darwin' ? /mac/i : /linux/i;
      const preferred = files.find((f) => platKey.test(f.name)) || files[0];
      state.selectedFile = preferred;
      $('#modalFiles').hidden = false;
      $('#filesList').innerHTML = files.slice(0, 8).map((f) => `
        <button type="button" class="file-opt ${f === preferred ? 'active' : ''}"
                data-url="${esc(f.url)}" data-name="${esc(f.name)}">
          <span>${icon('package')}</span><span class="fname">${esc(f.name)}</span>
          <span class="fsize">${fmtSize(f.size)}${f.downloads ? ` · ${fmtNum(f.downloads)} downloads` : ''}</span>
        </button>`).join('');
      $$('#filesList .file-opt').forEach((el) => {
        el.addEventListener('click', () => {
          $$('#filesList .file-opt').forEach((o) => o.classList.remove('active'));
          el.classList.add('active');
          state.selectedFile = { url: el.dataset.url, name: el.dataset.name };
        });
      });
      btn.disabled = false;
    } else {
      $('#modalFiles').hidden = true;
      state.selectedFile = null;
      btn.disabled = true;
      btn.textContent = 'No downloadable file';
    }
  } catch (err) {
    if (state.selected !== item) return;
    $('#modalDesc').textContent = `Couldn't load details (${err.message}).`;
    state.selectedFile = null;
    btn.disabled = true;
  }
}

function updateGallery() {
  const imgs = state.selectedImages || [];
  const img = $('#modalImage');
  if (!imgs.length) {
    img.style.display = 'none';
    $('#imgCounter').textContent = '0 / 0';
    return;
  }
  img.style.display = '';
  img.classList.remove('loaded');
  img.onload = () => img.classList.add('loaded');
  img.src = imgs[state.imgIndex];
  $('#imgCounter').textContent = `${state.imgIndex + 1} / ${imgs.length}`;
}

/* ------------------------------------------------------------------ install */
function setProgress(percent, text) {
  const wrap = $('#progressWrap');
  if (percent === null && !text) { wrap.hidden = true; return; }
  wrap.hidden = false;
  const bar = $('#progressBar');
  if (percent === null) {
    bar.classList.add('indeterminate');
    bar.style.width = '40%';
  } else {
    bar.classList.remove('indeterminate');
    bar.style.width = `${Math.min(100, Math.max(0, percent))}%`;
  }
  $('#installProgress').textContent = text || '';
}

async function doUninstall() {
  const item = state.selected;
  if (!item || !item.local) return;
  if (!confirm(`Delete “${item.name}” from your mods folder? This can’t be undone.`)) return;
  const btn = $('#uninstallBtn');
  btn.disabled = true;
  try {
    await apiPost('/api/uninstall', { dir: item.dir });
    toast(`Removed ${item.name}`, 'ok');
    closeModal();
    loadInstalled();
    refreshCounts();
  } catch (err) { toast(`Couldn't remove: ${err.message}`, 'err'); }
  btn.disabled = false;
}

async function doInstall() {
  const item = state.selected;
  if (!item) return;
  const btn = $('#installBtn');

  if (item.action === 'official-page') {
    if (DESKTOP) window.ff.openExternal(item.url);
    else window.open(item.url, '_blank', 'noopener');
    return;
  }

  if (item.local) {
    if (!item.exe) return;
    try {
      await apiPost('/api/launch', { exe: item.exe });
      toast(`Launched ${item.name}`, 'ok');
    } catch (err) { toast(`Couldn't launch: ${err.message}`, 'err'); }
    return;
  }

  if (!state.selectedFile || !state.selectedFile.url) {
    toast('No downloadable file found for this mod.', 'err');
    return;
  }
  btn.disabled = true;
  setProgress(null, 'Starting download…');
  try {
    const { id } = await apiPost('/api/install/start', {
      name: item.name,
      url: state.selectedFile.url,
      fileName: state.selectedFile.name,
      sourceId: item.id,
      sourceName: item.name,
    });
    let job;
    for (;;) {
      await new Promise((r) => setTimeout(r, 350));
      job = await api(`/api/install/${id}`);
      if (job.state === 'downloading') {
        setProgress(job.percent, job.total
          ? `Downloading… ${fmtSize(job.received)} / ${fmtSize(job.total)}${job.percent !== null ? ` (${job.percent}%)` : ''}`
          : `Downloading… ${fmtSize(job.received)}`);
      } else if (job.state === 'extracting') {
        setProgress(null, 'Extracting…');
      } else break;
    }
    if (job.state === 'error') throw new Error(job.error || 'install failed');
    setProgress(100, 'Done');
    toast(`Installed ${job.result.name}`, 'ok', 5000);
    item.installed = true;
    state.installedNames.add(String(item.name).toLowerCase().trim());
    btn.innerHTML = `${icon('check')} Installed — install again`;
    renderItems();
    if (DESKTOP && state.config?.osNotifications !== false) {
      window.ff.notify({ title: 'FunkForge', body: `Installed ${job.result.name}` });
    }
    refreshCounts();
    setTimeout(() => setProgress(null, ''), 1600);
  } catch (err) {
    setProgress(null, '');
    toast(`Install failed: ${err.message}`, 'err', 6000);
  }
  btn.disabled = false;
}

/* -------------------------------------------------------------- mods folder */
async function changeFolder() {
  let picked = null;
  if (DESKTOP) {
    picked = await window.ff.pickFolder({
      title: 'Choose your mods folder',
      defaultPath: state.config?.modsFolder,
    });
  } else {
    const typed = prompt('Mods folder path:', state.config?.modsFolder || '');
    picked = typed && typed.trim() ? typed.trim() : null;
  }
  if (!picked) return;
  await saveConfig({ modsFolder: picked });
  toast(`Mods folder set to ${picked}`, 'ok');
  refreshFolderCard();
  if (state.view === 'installed') loadInstalled();
}

async function openFolder() {
  const dir = state.config?.modsFolder;
  if (!dir) return;
  if (!DESKTOP) { toast('Opening folders is only available in the desktop app.', 'info'); return; }
  const res = await window.ff.openPath(dir);
  if (!res.ok) toast(`Couldn't open the folder${res.error ? `: ${res.error}` : ''}`, 'err');
}

function displayPath(p) {
  if (!p) return '';
  const home = state.meta?.homeDir;
  if (home && (p === home || p.startsWith(`${home}/`) || p.startsWith(`${home}\\`))) {
    return `~${p.slice(home.length)}`;
  }
  return p;
}

async function refreshFolderCard() {
  const p = state.config?.modsFolder || '—';
  $('#folderPath').textContent = displayPath(p);
  $('#folderPath').title = p;
  $('#setModsFolder').value = displayPath(state.config?.modsFolder);
  $('#folderHint').textContent = DESKTOP ? '' : 'Browser preview: native picking is disabled here.';
}

/* -------------------------------------------------------------------- config */
async function saveConfig(patch) {
  state.config = { ...(state.config || {}), ...patch };
  await apiPost('/api/config', patch);
  refreshFolderCard();
  if (patch.theme) applyTheme(patch.theme);
}

/* --------------------------------------------------------------- navigation */
/**
 * Switch panes without touching the search box.
 *
 * This is separate from setView() on purpose: the search handler calls this
 * after setting state.query. Routing it through setView() used to wipe the
 * query it had just set, so every search silently reset to "browse all".
 */
const RESULT_VIEWS = ['discover', 'tools', 'installed'];

function switchPane(view) {
  $$('.nav-item').forEach((b) => {
    const active = b.dataset.view === view;
    b.classList.toggle('is-active', active);
    if (active) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  $('#settingsBtn').classList.toggle('is-active', view === 'settings');
  requestAnimationFrame(moveNavIndicator);
  $('#resultsView').hidden = !RESULT_VIEWS.includes(view);
  $('#historyView').hidden = view !== 'history';
  $('#settingsView').hidden = view !== 'settings';
  $('#toolbar').hidden = !RESULT_VIEWS.includes(view);
  $('#toolsIntro').hidden = view !== 'tools';
  $('#search').placeholder = view === 'tools'
    ? 'Search engines & tools…'
    : 'Search mods, tools, sounds…';
  $('#loadMore').hidden = true;
  // Restart the view entrance animation on every tab switch.
  const pane = view === 'history' ? $('#historyView')
    : view === 'settings' ? $('#settingsView') : $('#resultsView');
  pane.classList.remove('view-enter');
  void pane.offsetWidth;
  pane.classList.add('view-enter');
}

/** User-driven navigation (nav click): resets search and reloads. */
function setView(view) {
  state.view = view;
  if (view === 'discover') {
    state.query = '';
    $('#search').value = '';
    $('#clearSearch').hidden = true;
  }
  switchPane(view);

  if (view === 'discover') loadDiscover();
  else if (view === 'tools') loadTools();
  else if (view === 'installed') loadInstalled();
  else if (view === 'history') loadHistory();
}

/** Search: keeps the typed query intact (this is the bug fix). */
function runSearch(q) {
  state.query = q;
  if (state.view === 'tools') {
    const needle = q.toLowerCase();
    $$('#grid .card').forEach((card) => {
      card.style.display = card.textContent.toLowerCase().includes(needle) ? '' : 'none';
    });
    return;
  }
  if (state.view !== 'discover') {
    state.view = 'discover';
    switchPane('discover');
  }
  loadDiscover();
}

/* ------------------------------------------------------------------ settings */
function fillSettings() {
  const c = state.config || {};
  $('#setModsFolder').value = displayPath(c.modsFolder);
  $('#setGameExe').value = c.gameExe || '';
  renderThemePicker(c.theme || 'midnight');
  $('#setMinDownloads').value = c.minDownloads ?? 0;
  $('#setAutoCheckUpdates').checked = !!c.autoCheckUpdates;
  applyTheme(c.theme || 'midnight');
  applyLayout(c.view || 'grid');
}

async function pickExe() {
  let picked = null;
  if (DESKTOP) {
    picked = await window.ff.pickFile({
      title: 'Select the game executable',
      filters: [{ name: 'Executables', extensions: ['exe', 'app', 'bin', 'sh'] }],
    });
  } else {
    const typed = prompt('Game executable path:', state.config?.gameExe || '');
    picked = typed && typed.trim() ? typed.trim() : null;
  }
  if (!picked) return;
  $('#setGameExe').value = picked;
}

async function checkUpdates(manual = true) {
  const status = $('#updateStatus');
  const btn = $('#checkUpdatesBtn');
  const openBtn = $('#openReleaseBtn');
  if (manual) { status.textContent = 'Checking GitHub…'; btn.disabled = true; }
  try {
    const data = await api('/api/update-check');
    status.textContent = data.message;
    status.className = data.state === 'update-available' ? 'update-available' : '';
    if (data.state === 'update-available' && data.url) {
      state.updateUrl = data.url;
      openBtn.hidden = false;
      if (!manual) toast(data.message, 'info', 6000);
    } else {
      openBtn.hidden = true;
      state.updateUrl = null;
    }
    return data;
  } catch (err) {
    status.textContent = `Couldn't check for updates (${err.message}).`;
    return null;
  } finally {
    btn.disabled = false;
  }
}

async function refreshCounts() {
  try {
    const d = await api('/api/local');
    state.installed = d.mods || [];
    state.installedNames = new Set(state.installed.map((m) => String(m.name).toLowerCase().trim()));
    const el = $('#installedCount');
    el.textContent = String(state.installed.length);
    // Little bump so a change is noticeable.
    el.animate(
      [{ transform: 'scale(1)' }, { transform: 'scale(1.28)' }, { transform: 'scale(1)' }],
      { duration: 340, easing: 'cubic-bezier(.22,1,.36,1)' },
    );
  } catch (_) { /* ignore */ }
}

/* --------------------------------------------------------------------- wiring */
function wire() {
  if (DESKTOP) {
    $('#windowControls').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-act]');
      if (!btn) return;
      const act = btn.dataset.act;
      if (act === 'minimize') window.ff.minimize();
      else if (act === 'maximize') window.ff.maximize();
      else if (act === 'close') window.ff.close();
    });
  } else {
    $('#windowControls').hidden = true;
  }

  $('#nav').addEventListener('click', (e) => {
    const btn = e.target.closest('.nav-item');
    if (btn) setView(btn.dataset.view);
  });
  $('#settingsBtn').addEventListener('click', () => setView('settings'));
  $('#refreshBtn').addEventListener('click', () => {
    const btn = $('#refreshBtn');
    btn.classList.add('spinning');
    setTimeout(() => btn.classList.remove('spinning'), 700);
    if (state.view === 'tools') loadTools();
    else if (state.view === 'installed') loadInstalled();
    else loadDiscover();
  });
  $('#uninstallBtn').addEventListener('click', doUninstall);
  $('#checkUpdatesBtn').addEventListener('click', () => checkUpdates(true));
  $('#openReleaseBtn').addEventListener('click', () => {
    if (!state.updateUrl) return;
    if (DESKTOP) window.ff.openExternal(state.updateUrl);
    else window.open(state.updateUrl, '_blank', 'noopener');
  });

  /* ---------------- search (fixed) ---------------- */
  let debounce;
  $('#search').addEventListener('input', (e) => {
    const v = e.target.value;
    $('#clearSearch').hidden = !v;
    clearTimeout(debounce);
    debounce = setTimeout(() => runSearch(v.trim()), 360);
  });
  $('#search').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      clearTimeout(debounce);
      runSearch(e.target.value.trim());
    }
    if (e.key === 'Escape' && e.target.value) {
      e.target.value = '';
      $('#clearSearch').hidden = true;
      runSearch('');
    }
  });
  $('#clearSearch').addEventListener('click', () => {
    $('#search').value = '';
    $('#clearSearch').hidden = true;
    runSearch('');
    $('#search').focus();
  });

  $('#sort').addEventListener('change', (e) => {
    state.sort = e.target.value;
    if (state.view === 'discover') loadDiscover();
  });

  const layoutHandler = (e) => {
    const btn = e.target.closest('[data-view]');
    if (!btn) return;
    applyLayout(btn.dataset.view);
    saveConfig({ view: btn.dataset.view });
  };
  $('#viewToggle').addEventListener('click', layoutHandler);
  $('#setViewToggle').addEventListener('click', layoutHandler);

  $('#loadMore').addEventListener('click', () => {
    state.page += 1;
    loadDiscover(false);
  });

  const openCard = (card) => {
    if (!card) return;
    const id = card.dataset.id;
    const local = card.dataset.local === '1';
    const item = state.items.find((it) => String(local ? it.dir : it.id) === id);
    if (item) openDetail(item);
  };
  $('#grid').addEventListener('click', (e) => openCard(e.target.closest('.card')));
  $('#grid').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const card = e.target.closest('.card');
    if (card) { e.preventDefault(); openCard(card); }
  });

  $('#modalClose').addEventListener('click', closeModal);
  $('#modal').addEventListener('click', (e) => { if (e.target === $('#modal')) closeModal(); });
  $('#prevImg').addEventListener('click', () => {
    if (!state.selectedImages.length) return;
    state.imgIndex = (state.imgIndex - 1 + state.selectedImages.length) % state.selectedImages.length;
    updateGallery();
  });
  $('#nextImg').addEventListener('click', () => {
    if (!state.selectedImages.length) return;
    state.imgIndex = (state.imgIndex + 1) % state.selectedImages.length;
    updateGallery();
  });
  $('#installBtn').addEventListener('click', doInstall);
  $('#openPageBtn').addEventListener('click', () => {
    const item = state.selected;
    if (!item || !item.url) return;
    if (DESKTOP) window.ff.openExternal(item.url);
    else window.open(item.url, '_blank', 'noopener');
  });

  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    if (btn.dataset.act === 'change-folder') changeFolder();
    else if (btn.dataset.act === 'open-folder') openFolder();
    else if (btn.dataset.act === 'pick-exe') pickExe();
  });

  $('#saveSettings').addEventListener('click', async () => {
    await saveConfig({
      modsFolder: $('#setModsFolder').value.trim(),
      gameExe: $('#setGameExe').value.trim(),
      theme: pendingTheme,
      view: state.layout,
      minDownloads: Number($('#setMinDownloads').value) || 0,
      autoCheckUpdates: $('#setAutoCheckUpdates').checked,
    });
    fillSettings();
    const note = $('#saveNote');
    note.textContent = 'Saved';
    note.animate([{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }],
      { duration: 260, easing: 'cubic-bezier(.22,1,.36,1)' });
    setTimeout(() => { note.textContent = ''; }, 2200);
  });
  // Theme swatches live-preview on click, persist only on Save.

  $('#clearHistory').addEventListener('click', async () => {
    if (!confirm('Clear all activity history?')) return;
    try {
      await apiPost('/api/history/clear');
      toast('History cleared', 'ok');
      loadHistory();
    } catch (err) {
      toast(`Couldn't clear history: ${err.message}`, 'err');
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeModal();
    if (e.key === '/' && document.activeElement !== $('#search')) {
      e.preventDefault();
      $('#search').focus();
    }
    if (!$('#modal').hidden) {
      if (e.key === 'ArrowLeft') $('#prevImg').click();
      if (e.key === 'ArrowRight') $('#nextImg').click();
    }
  });

  $('#content').addEventListener('scroll', () => {
    const el = $('#content');
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 420) {
      if (state.view === 'discover' && state.more && !state.loading) {
        state.page += 1;
        loadDiscover(false);
      }
    }
  });

  window.addEventListener('resize', moveNavIndicator);
}

/* ---------------------------------------------------------------------- init */
async function init() {
  wire();
  try {
    state.meta = await api('/api/meta');
    state.config = state.meta.config;
    fillSettings();
    refreshFolderCard();
    $('#platformNote').textContent = state.meta.electron
      ? `Electron · ${state.meta.platform}`
      : `Browser preview · ${state.meta.platform}`;
    $('#verLabel').textContent = `v${state.meta.version}`;
    $('#updateVersionLabel').textContent = `FunkForge v${state.meta.version}`;
    if (DESKTOP) {
      const info = await window.ff.info().catch(() => null);
      if (info) {
        $('#verLabel').textContent = `v${info.version}`;
        $('#updateVersionLabel').textContent = `FunkForge v${info.version}`;
        $('#dataDirLabel').textContent = info.dataDir || '~/.funkforge';
      }
    } else {
      $('#dataDirLabel').textContent = '~/.funkforge';
    }
  } catch (err) {
    setConn('err', 'Backend offline');
    setStatus(`Backend unreachable: ${err.message}`);
    return;
  }

  moveNavIndicator();
  await checkHealth();
  loadDiscover();
  refreshCounts();
  if (state.config?.autoCheckUpdates) checkUpdates(false);
}

init();
