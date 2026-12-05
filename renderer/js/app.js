/* ==========================================================================
   FunkForge (Beta) — renderer
   Plain browser JS. Runs unchanged inside Electron and in a normal browser;
   OS-specific features light up only when `window.ff` (the preload bridge)
   is present.
   ========================================================================== */
'use strict';

const DESKTOP = typeof window.ff !== 'undefined';

const state = {
  view: 'discover',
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
  selectedFiles: [],
  selectedImages: [],
  imgIndex: 0,
};

let settingsCloseTimer = null;
let detailRequestId = 0;
let updateCloseTimer = null;
let updateCheckRequested = false;
let currentUpdateStatus = { phase: 'idle' };
let updateDialogMode = 'status';

/* ------------------------------------------------------------------ helpers */
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const esc = (s) => String(s ?? '').replace(/[&<>"']/g,
  (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const fmtNum = (n) => {
  const v = Number(n) || 0;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}k`;
  return String(v);
};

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

/** Render only GameBanana fields that were actually returned, including zero. */
function gameBananaStatsHtml(item) {
  const stats = [];
  if (item.author) stats.push(`<span class="author" title="Author">👤 ${esc(item.author)}</span>`);
  const counts = [
    ['downloads', '⬇', 'Downloads'], ['likes', '❤️', 'Likes'], ['views', '◉', 'Views'],
    ['favorites', '♡', 'Favorites'], ['subscribers', '♧', 'Subscribers'], ['comments', '▤', 'Comments'],
  ];
  for (const [key, icon, label] of counts) {
    const value = item[key];
    if (value === null || value === undefined || value === '' || !Number.isFinite(Number(value))) continue;
    stats.push(`<span class="stat-count" title="${label}">${icon} ${fmtNum(value)}</span>`);
  }
  if (item.added !== null && item.added !== undefined && Number(item.added) > 0) {
    stats.push(`<span class="stat-date" title="Publish date">📅 ${fmtDate(item.added)}</span>`);
  }
  if (item.modified !== null && item.modified !== undefined && Number(item.modified) > 0
      && Number(item.modified) !== Number(item.added)) {
    stats.push(`<span class="stat-date" title="Last updated">↻ ${fmtDate(item.modified)}</span>`);
  }
  return stats.join('');
}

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
  const icon = kind === 'ok' ? '✅' : kind === 'err' ? '⚠️' : 'ℹ️';
  el.innerHTML = `<span>${icon}</span><span>${esc(msg)}</span>`;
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
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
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
  if (!active || !ind) return;
  ind.style.height = `${active.offsetHeight - 10}px`;
  ind.style.transform = `translateY(${active.offsetTop + 5}px)`;
  ind.classList.add('on');
}

/* ------------------------------------------------------------ settings pop-up */
function openSettings() {
  clearTimeout(settingsCloseTimer);
  fillSettings();
  const overlay = $('#settingsView');
  overlay.hidden = false;
  overlay.setAttribute('aria-hidden', 'false');
  $$('.nav-item').forEach((b) => b.classList.toggle('is-active', b.dataset.view === 'settings'));
  moveNavIndicator();
  requestAnimationFrame(() => {
    overlay.classList.add('show');
    $('#settingsClose').focus();
  });
}

function closeSettings() {
  const overlay = $('#settingsView');
  if (overlay.hidden) return;
  overlay.classList.remove('show');
  overlay.setAttribute('aria-hidden', 'true');
  $$('.nav-item').forEach((b) => b.classList.toggle('is-active', b.dataset.view === state.view));
  moveNavIndicator();
  clearTimeout(settingsCloseTimer);
  settingsCloseTimer = setTimeout(() => { overlay.hidden = true; }, 260);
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
}

function closeModal() {
  const m = $('#modal');
  if (m.hidden) return;
  m.classList.remove('show');
  clearTimeout(modalCloseTimer);
  modalCloseTimer = setTimeout(() => { m.hidden = true; }, 240);
  detailRequestId += 1;
  state.selected = null;
}

/* -------------------------------------------------------------- app updates */
function cleanReleaseLine(value) {
  return String(value || '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`~]/g, '')
    .trim();
}

function renderUpdateNotes(rawNotes) {
  const box = $('#updateNotes');
  box.replaceChildren();
  const lines = String(rawNotes || '').replace(/\r/g, '').split('\n')
    .filter((line) => line.trim() && !/^\s*\|/.test(line) && !/^\s*[-| ]{3,}$/.test(line))
    .slice(0, 40);
  if (!lines.length) {
    const p = document.createElement('p');
    p.textContent = 'Release notes are available on the FunkForge GitHub release page.';
    box.appendChild(p);
    return;
  }

  let list = null;
  for (const source of lines) {
    const line = source.trim();
    const bullet = line.match(/^[-*•]\s+(.+)/);
    if (bullet) {
      if (!list) { list = document.createElement('ul'); box.appendChild(list); }
      const li = document.createElement('li');
      li.textContent = cleanReleaseLine(bullet[1]);
      list.appendChild(li);
      continue;
    }
    list = null;
    const heading = line.match(/^#{1,4}\s+(.+)/);
    const el = document.createElement(heading ? 'h3' : 'p');
    el.textContent = cleanReleaseLine(heading ? heading[1] : line);
    box.appendChild(el);
  }
}

function updateDialogVisible() { return !$('#updateModal').hidden; }

function showUpdateDialog(mode = 'status') {
  clearTimeout(updateCloseTimer);
  updateDialogMode = mode;
  const modal = $('#updateModal');
  modal.hidden = false;
  modal.setAttribute('aria-hidden', 'false');
  renderUpdateDialog();
  requestAnimationFrame(() => {
    modal.classList.add('show');
    $('#updateAction').focus();
  });
}

function closeUpdateDialog() {
  const modal = $('#updateModal');
  if (modal.hidden) return;
  modal.classList.remove('show');
  modal.setAttribute('aria-hidden', 'true');
  clearTimeout(updateCloseTimer);
  updateCloseTimer = setTimeout(() => { modal.hidden = true; }, 260);
}

function renderUpdateDialog() {
  const s = currentUpdateStatus || { phase: 'idle' };
  const mode = updateDialogMode;
  const title = $('#updateTitle');
  const eyebrow = $('#updateEyebrow');
  const summary = $('#updateSummary');
  const action = $('#updateAction');
  const later = $('#updateLater');
  const notes = $('#updateNotes');
  const progress = $('#updateProgressWrap');
  const foot = $('#updateFootnote');
  const glyph = $('#updateMarkGlyph');
  const setNotes = (text, show) => {
    notes.hidden = !show;
    if (show) renderUpdateNotes(text);
  };

  progress.hidden = true;
  action.disabled = false;
  later.hidden = false;
  foot.textContent = '';
  glyph.textContent = '↗';

  if (mode === 'whats-new') {
    const version = s.version || s.currentVersion || '';
    eyebrow.textContent = 'UPDATE COMPLETE';
    title.textContent = `What’s new${version ? ` in v${version}` : ''}`;
    summary.textContent = `FunkForge is up to date${version ? ` — now running v${version}` : ''}.`;
    glyph.textContent = '✓';
    action.textContent = 'Done';
    later.hidden = true;
    foot.textContent = 'Release notes for this version of FunkForge.';
    setNotes(s.releaseNotes, true);
    return;
  }

  switch (s.phase) {
    case 'available':
      eyebrow.textContent = 'UPDATE AVAILABLE';
      title.textContent = `Version ${s.version || 'latest'} is ready`;
      summary.textContent = 'A newer version of FunkForge (Beta) is available.';
      action.textContent = s.canInstall ? 'Download update' : 'Open download page';
      glyph.textContent = '↑';
      foot.textContent = s.canInstall
        ? 'Nothing downloads until you choose the button above.'
        : DESKTOP
          ? 'This build cannot safely self-install updates. Download the new installer and replace the current app.'
          : 'A browser cannot replace a desktop app. Open the release page to download an installer.';
      setNotes(s.releaseNotes, true);
      break;
    case 'checking':
      eyebrow.textContent = 'CHECKING';
      title.textContent = 'Looking for updates…';
      summary.textContent = 'Checking the official FunkForge release feed.';
      action.textContent = 'Checking…';
      action.disabled = true;
      setNotes('', false);
      break;
    case 'downloading': {
      const percent = Math.round(Number(s.percent) || 0);
      eyebrow.textContent = 'DOWNLOADING';
      title.textContent = 'Getting the update…';
      summary.textContent = 'The update is being verified and saved locally.';
      progress.hidden = false;
      $('#updateProgressBar').style.width = `${percent}%`;
      $('#updateProgressLabel').textContent = percent ? `${percent}% downloaded` : 'Preparing download…';
      action.textContent = 'Downloading…';
      action.disabled = true;
      later.textContent = 'Continue in background';
      setNotes(s.releaseNotes, true);
      break;
    }
    case 'downloaded':
      eyebrow.textContent = 'READY TO INSTALL';
      title.textContent = 'Restart to finish updating';
      summary.textContent = `Version ${s.version || ''} has been downloaded and verified.`;
      action.textContent = 'Restart & install';
      glyph.textContent = '✓';
      foot.textContent = 'Your settings and installed mods stay on this computer.';
      setNotes(s.releaseNotes, true);
      break;
    case 'current':
      eyebrow.textContent = 'ALL CAUGHT UP';
      title.textContent = 'You’re up to date';
      summary.textContent = s.message || `FunkForge v${s.currentVersion || ''} is the latest release.`;
      action.textContent = 'Check again';
      glyph.textContent = '✓';
      setNotes('', false);
      break;
    case 'error':
      eyebrow.textContent = 'UPDATE CHECK';
      title.textContent = 'Couldn’t check for updates';
      summary.textContent = s.message || 'Check your connection and try again.';
      action.textContent = 'Try again';
      glyph.textContent = '!';
      foot.textContent = 'No update was installed. Your current app is unchanged.';
      setNotes('', false);
      break;
    case 'unsupported':
      eyebrow.textContent = 'DESKTOP APP';
      title.textContent = 'Updates require the installed app';
      summary.textContent = s.message || 'Use the desktop build to check for updates.';
      action.textContent = 'Open releases';
      setNotes('', false);
      break;
    default:
      eyebrow.textContent = 'FUNKFORGE UPDATE';
      title.textContent = 'Check for updates';
      summary.textContent = 'See whether a newer FunkForge build is available.';
      action.textContent = 'Check now';
      setNotes('', false);
  }
}

function updateTriggerLabel(status) {
  const button = $('#updateTrigger');
  if (!button) return;
  button.hidden = false;
  const label = button.querySelector('span');
  const dot = $('#updateDot');
  const phase = status?.phase || 'idle';
  if (phase === 'available') label.textContent = 'Update ready';
  else if (phase === 'downloaded') label.textContent = 'Restart to update';
  else if (phase === 'downloading') label.textContent = 'Downloading…';
  else if (phase === 'checking') label.textContent = 'Checking…';
  else if (phase === 'current') label.textContent = status?.message ? 'Preview build' : 'Up to date';
  else if (phase === 'error') label.textContent = 'Retry updates';
  else label.textContent = 'Updates';
  dot.hidden = !['available', 'downloaded'].includes(phase);
  button.classList.toggle('has-update', ['available', 'downloaded'].includes(phase));
}

function applyUpdateStatus(status) {
  if (!status) return;
  currentUpdateStatus = status;
  updateTriggerLabel(status);
  if (updateDialogVisible() && updateDialogMode === 'status') renderUpdateDialog();

  if (status.phase === 'available' || status.phase === 'downloaded') {
    updateCheckRequested = false;
    showUpdateDialog('status');
  } else if (updateCheckRequested && ['current', 'error', 'unsupported'].includes(status.phase)) {
    updateCheckRequested = false;
    showUpdateDialog('status');
  }
}

async function checkForAppUpdates() {
  updateCheckRequested = true;
  currentUpdateStatus = {
    ...currentUpdateStatus,
    phase: 'checking',
    currentVersion: state.meta?.version || currentUpdateStatus.currentVersion || '',
  };
  showUpdateDialog('status');

  if (!DESKTOP) {
    try {
      const status = await api('/api/update-check');
      applyUpdateStatus(status);
    } catch (error) {
      applyUpdateStatus({
        phase: 'error',
        currentVersion: state.meta?.version || '',
        message: error.message || 'Could not reach GitHub Releases. Try again later.',
      });
    }
    return;
  }

  try {
    const result = await window.ff.checkForUpdates();
    if (result?.unsupported) applyUpdateStatus({ phase: 'unsupported', message: 'Updates are available in the installed desktop app.' });
    else if (result?.ok === false) applyUpdateStatus({ phase: 'error', message: result.error || 'Check your connection and try again.' });
  } catch (error) {
    applyUpdateStatus({ phase: 'error', message: error.message });
  }
}

async function updateActionClick() {
  const s = currentUpdateStatus || {};
  if (updateDialogMode === 'whats-new') { closeUpdateDialog(); return; }
  if (s.phase === 'available') {
    if (!s.canInstall) {
      const target = s.releaseUrl || 'https://github.com/Makerxm800/FunkForge/releases/latest';
      if (DESKTOP) await window.ff.openExternal(target);
      else window.open(target, '_blank', 'noopener');
      return;
    }
    $('#updateAction').disabled = true;
    try {
      const result = await window.ff.downloadUpdate();
      if (result?.manual) {
        await window.ff.openExternal(result.releaseUrl || s.releaseUrl);
      } else if (result?.ok === false) {
        applyUpdateStatus({ ...s, phase: 'error', message: result.error || 'Update download failed.' });
      }
    } catch (error) {
      applyUpdateStatus({ ...s, phase: 'error', message: error.message });
    }
    return;
  }
  if (s.phase === 'downloaded') {
    $('#updateAction').disabled = true;
    const ok = await window.ff.installUpdate().catch(() => false);
    if (!ok) applyUpdateStatus({ ...s, phase: 'error', message: 'The update could not be started. Please reopen the app and try again.' });
    return;
  }
  if (s.phase === 'unsupported') {
    const target = s.releaseUrl || 'https://github.com/Makerxm800/FunkForge/releases/latest';
    if (DESKTOP) await window.ff.openExternal(target);
    else window.open(target, '_blank', 'noopener');
    return;
  }
  if (s.phase === 'downloading' || s.phase === 'checking') return;
  checkForAppUpdates();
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
    ? (item.preview ? `/api/local-img?path=${encodeURIComponent(item.preview)}` : '')
    : (item.images && item.images[0]
      ? `/api/img?url=${encodeURIComponent(item.images[0])}` : '');

  const badges = [];
  if (item.model && item.model !== 'Mod') badges.push(`<span class="badge badge-type">${esc(item.model)}</span>`);
  if (item.engine) badges.push(`<span class="badge badge-engine">⚙ ${esc(String(item.engine).replace(' Engine', ''))}</span>`);
  if (isLocal && item.size) badges.push(`<span class="badge badge-size">${fmtSize(item.size)}</span>`);

  const meta = isLocal
    ? `<span class="author">${esc(item.name)}</span><span>📦 ${fmtSize(item.size)}</span>`
    : gameBananaStatsHtml(item);

  // Stagger the entrance, but cap it so late cards don't crawl in.
  const delay = Math.min(index, 14) * 28;

  return `
    <article class="card" style="--d:${delay}ms"
             data-id="${esc(isLocal ? item.dir : item.id)}" data-local="${isLocal ? 1 : 0}">
      <div class="card-img-wrap">
        ${img
          ? `<img class="card-img" loading="lazy" src="${esc(img)}" alt=""
                 onload="this.classList.add('loaded')"
                 onerror="this.style.display='none';this.nextElementSibling.style.display='grid'">`
          : ''}
        <div class="card-img-fallback" style="${img ? 'display:none' : ''}">${esc(initials(item.name))}</div>
        ${item.official ? '<span class="card-official">🌟 OFFICIAL</span>' : ''}
        ${(isLocal || item.installed) ? '<span class="card-installed">✓ INSTALLED</span>' : ''}
      </div>
      <div class="card-body">
        <div class="card-title">${esc(item.name)}</div>
        <div class="card-meta">${meta}</div>
        <div class="card-badges">${badges.join('')}</div>
      </div>
    </article>`;
}

function renderItems() {
  const grid = $('#grid');
  grid.innerHTML = state.items.map(cardHtml).join('');

  const empty = !state.items.length;
  $('#empty').hidden = !empty;
  if (empty) {
    $('#emptyArt').textContent = state.view === 'installed' ? '📦' : '🎤';
    $('#emptyTitle').textContent = state.view === 'installed'
      ? 'No mods installed yet'
      : (state.query ? `No results for “${state.query}”` : 'Nothing to show');
    $('#emptyText').textContent = state.view === 'installed'
      ? 'Install something from Discover, or drop a mod folder into your mods folder.'
      : (state.query ? 'Try a different search term.' : 'Check your connection and try again.');
  }
  $('#resultsCount').textContent =
    `${state.items.length} ${state.view === 'installed' ? 'installed' : 'result'}${state.items.length === 1 ? '' : 's'}`;
  $('#loadMore').hidden = state.view === 'installed' || !state.more || empty;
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
  if (state.loading) return;
  state.loading = true;
  if (reset) { state.page = 1; state.items = []; showSkeletons(true); $('#grid').innerHTML = ''; $('#empty').hidden = true; }
  setStatus(state.query ? `Searching for “${state.query}”…` : 'Browsing mods…');
  setConn('loading', 'Loading…');

  try {
    const q = state.query
      ? `/api/search?q=${encodeURIComponent(state.query)}&page=${state.page}`
      : `/api/browse?page=${state.page}&sort=${state.sort}`;
    const data = await api(q);
    const fresh = (data.items || []).map((it) => ({
      ...it,
      installed: state.installedNames.has(String(it.name).toLowerCase().trim()),
    }));
    state.items = reset ? fresh : state.items.concat(fresh);
    state.more = !!data.more;
    showSkeletons(false);
    renderItems();
    setStatus(state.query ? `Found ${state.items.length} results` : `Loaded ${state.items.length} mods`);
    setConn('ok', 'Online');
  } catch (err) {
    showSkeletons(false);
    state.items = reset ? [] : state.items;
    renderItems();
    setConn('err', 'GameBanana unreachable');
    setStatus(`Couldn't reach GameBanana: ${err.message}`);
    if (reset) toast(`Couldn't load mods: ${err.message}`, 'err', 5200);
  } finally {
    state.loading = false;
  }
}

async function loadInstalled() {
  showSkeletons(true);
  $('#grid').innerHTML = '';
  $('#empty').hidden = true;
  try {
    const data = await api('/api/local');
    state.installed = data.mods || [];
    state.installedNames = new Set(state.installed.map((m) => String(m.name).toLowerCase().trim()));
    state.items = state.installed.map((m) => ({ ...m, local: true }));
    showSkeletons(false);
    renderItems();
    setStatus(`${state.installed.length} mod(s) in ${data.folder}`);
    setConn('ok', 'Online');
  } catch (err) {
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
  install: '📥', uninstall: '🗑', launch: '🎮', settings: '⚙',
};

async function loadHistory() {
  const box = $('#historyList');
  let entries;
  try {
    entries = await api('/api/history');
  } catch (_) {
    box.innerHTML = '<div class="empty"><div class="empty-art">⚠️</div><h3>Couldn’t load history</h3></div>';
    return;
  }
  if (!entries.length) {
    box.innerHTML = `<div class="empty">
      <div class="empty-art">🕘</div>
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
            <div class="history-icon k-${esc(e.kind || 'other')}">${HISTORY_ICONS[e.kind] || '•'}</div>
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
  const requestId = ++detailRequestId;
  state.selected = item;
  state.selectedFile = null;
  state.selectedFiles = [];
  state.imgIndex = 0;
  $('#installProgress').textContent = '';
  $('#filesList').replaceChildren();
  $('#localNotice').hidden = true;
  $('#localNotice').classList.remove('warning');

  const btn = $('#installBtn');
  const pageBtn = $('#openPageBtn');
  const folderBtn = $('#openFolderBtn');
  const removeBtn = $('#removeBtn');

  if (item.local) {
    const suspicious = !item.exe && Number(item.size) > 0 && Number(item.size) < 1024;
    $('#modalTitle').textContent = item.name;
    $('#modalBadges').innerHTML = [
      '<span class="badge badge-installed">✓ Installed</span>',
      `<span class="badge badge-type">${item.exe ? 'Standalone game' : 'Content pack'}</span>`,
      item.engine ? `<span class="badge badge-engine">⚙ ${esc(item.engine)}</span>` : '',
      item.size ? `<span class="badge badge-size">${fmtSize(item.size)}</span>` : '',
    ].join('');
    $('#modalMeta').innerHTML = `
      <span class="meta-path">📁 ${esc(item.dir)}</span>
      ${item.downloadName ? `<span>📦 Source file: ${esc(item.downloadName)}</span>` : ''}
      ${item.installedAt ? `<span>↓ Installed ${new Date(item.installedAt).toLocaleDateString()}</span>` : ''}`;
    const canLaunch = Boolean(item.exe && DESKTOP && state.meta?.platform === 'win32');
    $('#modalDesc').textContent = suspicious
      ? 'This folder is unusually small for a mod and may be an incomplete download.'
      : item.exe
        ? canLaunch
          ? 'Standalone game files were found in this folder. You can launch the detected executable.'
          : 'A Windows game executable was found. Launching it is currently supported in the Windows desktop app.'
        : 'This is a files-only mod. Many FNF mods need a compatible game engine and do not include the original game.';
    $('#localNotice').hidden = false;
    $('#localNotice').classList.toggle('warning', suspicious);
    $('#localNoticeIcon').textContent = suspicious ? '!' : item.exe ? '✓' : 'i';
    $('#localNoticeTitle').textContent = suspicious
      ? 'This install may be incomplete'
      : item.exe ? 'Standalone game detected' : 'Content-only mod';
    $('#localNoticeText').textContent = suspicious
      ? `Only ${fmtSize(item.size)} is installed. Remove this copy, open the source page and choose the actual archive before reinstalling.`
      : item.exe
        ? 'FunkForge found a game executable inside this folder.'
        : 'That is normal for many mods. They provide content, not the original Friday Night Funkin’ game. Point the Mods folder setting at a compatible engine’s Mods directory.';
    $('#modalFiles').hidden = true;
    state.selectedImages = item.preview ? [`/api/local-img?path=${encodeURIComponent(item.preview)}`] : [];
    btn.hidden = !item.exe || !DESKTOP || state.meta?.platform !== 'win32';
    btn.textContent = '🎮 Launch';
    btn.className = 'btn btn-primary';
    btn.disabled = false;
    folderBtn.hidden = false;
    pageBtn.hidden = !item.sourceId;
    pageBtn.textContent = 'View on GameBanana';
    removeBtn.hidden = false;
    removeBtn.textContent = 'Remove';
    updateGallery();
    openModal();
    return;
  }

  btn.hidden = false;
  folderBtn.hidden = true;
  removeBtn.hidden = true;
  $('#modalTitle').textContent = item.name;
  $('#modalBadges').innerHTML = [
    item.official ? '<span class="badge badge-official">🌟 Official</span>' : '',
    item.installed ? '<span class="badge badge-installed">✓ Installed</span>' : '',
    item.engine ? `<span class="badge badge-engine">⚙ ${esc(item.engine)}</span>` : '',
    item.model && item.model !== 'Mod' ? `<span class="badge badge-type">${esc(item.model)}</span>` : '',
  ].join('');
  $('#modalMeta').innerHTML = gameBananaStatsHtml(item);
  $('#modalDesc').textContent = 'Loading description and original download files…';
  state.selectedImages = (item.images || []).map((u) => `/api/img?url=${encodeURIComponent(u)}`);
  btn.textContent = item.installed ? '✓ Installed' : '📥 Install';
  btn.className = 'btn btn-primary';
  btn.disabled = true;
  pageBtn.hidden = false;
  pageBtn.textContent = 'View on GameBanana';
  updateGallery();
  openModal();

  try {
    const data = await api(`/api/details/${encodeURIComponent(item.model || 'Mod')}/${item.id}`);
    if (requestId !== detailRequestId || state.selected !== item) return;
    const files = Array.isArray(data.files) ? data.files : [];
    $('#modalDesc').textContent = data.description || '(no description)';
    if (!files.length) {
      state.selectedFile = null;
      $('#modalFiles').hidden = true;
      $('#modalDesc').textContent = `${data.description || ''}${data.description ? '\n\n' : ''}No downloadable file was returned by GameBanana, so FunkForge will not guess a file ID or install a broken response. Open the source page to choose a file.`;
      btn.textContent = 'No file available';
      btn.disabled = true;
      return;
    }

    state.selectedFiles = files.slice(0, 12);
    state.selectedFile = state.selectedFiles[0];
    $('#modalFiles').hidden = false;
    $('#filesList').innerHTML = files.slice(0, 12).map((f, index) => `
      <button type="button" class="file-opt ${index === 0 ? 'active' : ''}" data-file-index="${index}" title="${esc(f.name)}">
        <span class="file-opt-icon">${/\.zip$/i.test(f.name) ? 'ZIP' : 'FILE'}</span>
        <span class="fname">${esc(f.name)}</span>
        <span class="fsize">${fmtSize(f.size) || 'Size unknown'}</span>
      </button>`).join('');
    btn.disabled = Boolean(item.installed);
  } catch (err) {
    if (requestId !== detailRequestId || state.selected !== item) return;
    state.selectedFile = null;
    $('#modalFiles').hidden = true;
    $('#modalDesc').textContent = `Couldn't load the real download details (${err.message}). Nothing will be installed until GameBanana returns a valid file. Open the source page to download it manually.`;
    btn.textContent = 'File info unavailable';
    btn.disabled = true;
  }
}

function updateGallery() {
  const imgs = state.selectedImages || [];
  const img = $('#modalImage');
  const fallback = $('#modalImageFallback');
  const nav = $('#galleryNav');
  if (!imgs.length) {
    img.style.display = 'none';
    fallback.hidden = false;
    nav.hidden = true;
    return;
  }
  fallback.hidden = false;
  nav.hidden = false;
  img.style.display = '';
  img.classList.remove('loaded');
  img.onload = () => { img.classList.add('loaded'); fallback.hidden = true; };
  img.onerror = () => { img.style.display = 'none'; fallback.hidden = false; };
  img.src = imgs[state.imgIndex];
  $('#imgCounter').textContent = `${state.imgIndex + 1} / ${imgs.length}`;
  $('#prevImg').disabled = imgs.length < 2;
  $('#nextImg').disabled = imgs.length < 2;
}

/* --------------------------------------------------------------- local launch */
async function launchLocalGame() {
  const item = state.selected;
  if (!item?.local || !item.exe) return;
  if (!DESKTOP) {
    toast('Launching a game is only available in the desktop app.', 'info');
    return;
  }

  const btn = $('#installBtn');
  const progress = $('#installProgress');
  btn.disabled = true;
  progress.textContent = 'Launching…';
  try {
    await apiPost('/api/launch', { exe: item.exe });
    progress.textContent = 'Launched';
    toast(`Launched ${item.name}`, 'ok');
  } catch (err) {
    progress.textContent = '';
    toast(`Couldn't launch ${item.name}: ${err.message}`, 'err', 6500);
  } finally {
    btn.disabled = false;
  }
}

/* ------------------------------------------------------------------ install */
async function doInstall() {
  const item = state.selected;
  if (!item || item.local) return;
  const btn = $('#installBtn');
  const prog = $('#installProgress');

  if (!state.selectedFile?.url) {
    toast('No verified GameBanana file is selected. Open the source page and choose a real download.', 'err', 6000);
    return;
  }
  btn.disabled = true;
  prog.textContent = 'Downloading and validating the original file…';
  try {
    const out = await apiPost('/api/install', {
      name: item.name,
      url: state.selectedFile.url,
      fileName: state.selectedFile.name,
      sourceId: item.id,
      sourceName: item.name,
    });
    prog.textContent = 'Installed';
    toast(`Installed ${out.name} from ${out.downloadName || 'GameBanana'}`, 'ok', 5000);
    item.installed = true;
    state.installedNames.add(String(item.name).toLowerCase().trim());
    btn.textContent = '✓ Installed';
    renderItems();
    if (DESKTOP) window.ff.notify({ title: 'FunkForge', body: `Installed ${out.name}` });
    refreshCounts();
    if (state.view === 'installed') loadInstalled();
  } catch (err) {
    prog.textContent = '';
    toast(`Install failed: ${err.message}`, 'err', 7000);
    btn.disabled = false;
  }
}

async function removeLocalMod() {
  const item = state.selected;
  if (!item?.local) return;
  if (!confirm(`Remove “${item.name}” from your mods folder? This cannot be undone.`)) return;
  const button = $('#removeBtn');
  button.disabled = true;
  $('#installProgress').textContent = 'Removing…';
  try {
    await apiPost('/api/uninstall', { dir: item.dir });
    toast(`Removed ${item.name}`, 'ok');
    closeModal();
    if (state.view === 'installed') loadInstalled();
    refreshCounts();
  } catch (err) {
    toast(`Couldn't remove: ${err.message}`, 'err');
  } finally {
    button.disabled = false;
    $('#installProgress').textContent = '';
  }
}

async function openSelectedFolder() {
  const item = state.selected;
  if (!item?.local) return;
  if (!DESKTOP) { toast('Opening folders is only available in the desktop app.', 'info'); return; }
  const result = await window.ff.openPath(item.dir);
  if (!result.ok) toast(`Couldn't open the mod folder${result.error ? `: ${result.error}` : ''}`, 'err');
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

async function refreshFolderCard() {
  const p = state.config?.modsFolder || '—';
  $('#folderPath').textContent = p;
  $('#folderPath').title = p;
  $('#setModsFolder').value = state.config?.modsFolder || '';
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
function switchPane(view) {
  $$('.nav-item').forEach((b) => {
    const active = b.dataset.view === view;
    b.classList.toggle('is-active', active);
    if (active) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  moveNavIndicator();
  $('#resultsView').hidden = !['discover', 'installed'].includes(view);
  $('#historyView').hidden = view !== 'history';
  $('#toolbar').hidden = !['discover', 'installed'].includes(view);
  $('#loadMore').hidden = true;
}

/** User navigation opens Settings as a pop-up; content tabs animate underneath. */
function setView(view) {
  if (view === 'settings') { openSettings(); return; }
  closeSettings();
  state.view = view;
  if (view === 'discover') {
    state.query = '';
    $('#search').value = '';
    $('#clearSearch').hidden = true;
  }
  switchPane(view);

  if (view === 'discover') loadDiscover();
  else if (view === 'installed') loadInstalled();
  else if (view === 'history') loadHistory();
}

/** Search: keeps the typed query intact (the search-reset bug fix). */
function runSearch(q) {
  closeSettings();
  state.query = q;
  if (state.view !== 'discover') {
    state.view = 'discover';
    switchPane('discover');
  }
  loadDiscover();
}

/* ------------------------------------------------------------------ settings */
function fillSettings() {
  const c = state.config || {};
  $('#setModsFolder').value = c.modsFolder || '';
  $('#setGameExe').value = c.gameExe || '';
  $('#setTheme').value = c.theme || 'midnight';
  $('#setMinDownloads').value = c.minDownloads ?? 0;
  $('#settingsVersion').textContent = `v${state.meta?.version || '—'}`;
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

  if (DESKTOP) {
    $('#updateTrigger').hidden = false;
    $('#updateTrigger').addEventListener('click', () => {
      if (['available', 'downloaded', 'downloading', 'checking'].includes(currentUpdateStatus.phase)) {
        showUpdateDialog('status');
      } else checkForAppUpdates();
    });
    window.ff.onUpdateStatus(applyUpdateStatus);
  } else {
    $('#updateTrigger').hidden = false;
    $('#updateTrigger').addEventListener('click', checkForAppUpdates);
  }

  $('#nav').addEventListener('click', (e) => {
    const btn = e.target.closest('.nav-item');
    if (btn) setView(btn.dataset.view);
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

  $('#grid').addEventListener('click', (e) => {
    const card = e.target.closest('.card');
    if (!card) return;
    const id = card.dataset.id;
    const local = card.dataset.local === '1';
    const item = state.items.find((it) => String(local ? it.dir : it.id) === id);
    if (item) openDetail(item);
  });

  $('#settingsClose').addEventListener('click', closeSettings);
  $('#settingsCheckUpdates').addEventListener('click', () => {
    if (['available', 'downloaded', 'downloading', 'checking'].includes(currentUpdateStatus.phase)) {
      showUpdateDialog('status');
    } else checkForAppUpdates();
  });
  $('#settingsView').addEventListener('click', (e) => { if (e.target === $('#settingsView')) closeSettings(); });
  $('#filesList').addEventListener('click', (e) => {
    const option = e.target.closest('.file-opt');
    if (!option) return;
    const file = (state.selectedFiles || [])[Number(option.dataset.fileIndex)];
    if (!file) return;
    state.selectedFile = file;
    $$('#filesList .file-opt').forEach((node) => node.classList.toggle('active', node === option));
    setStatus(`Selected ${file.name}${file.size ? ` · ${fmtSize(file.size)}` : ''}`);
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
  $('#installBtn').addEventListener('click', () => (
    state.selected?.local ? launchLocalGame() : doInstall()
  ));
  $('#openFolderBtn').addEventListener('click', openSelectedFolder);
  $('#removeBtn').addEventListener('click', removeLocalMod);
  $('#openPageBtn').addEventListener('click', () => {
    const item = state.selected;
    if (!item) return;
    const target = item.local && item.sourceId
      ? `https://gamebanana.com/mods/${encodeURIComponent(item.sourceId)}`
      : item.url;
    if (!target) return;
    if (DESKTOP) window.ff.openExternal(target);
    else window.open(target, '_blank', 'noopener');
  });

  $('#updateClose').addEventListener('click', closeUpdateDialog);
  $('#updateLater').addEventListener('click', closeUpdateDialog);
  $('#updateModal').addEventListener('click', (e) => { if (e.target === $('#updateModal')) closeUpdateDialog(); });
  $('#updateAction').addEventListener('click', updateActionClick);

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
      theme: $('#setTheme').value,
      view: state.layout,
      minDownloads: Number($('#setMinDownloads').value) || 0,
    });
    fillSettings();
    const note = $('#saveNote');
    note.textContent = 'Saved ✓';
    note.animate([{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }],
      { duration: 260, easing: 'cubic-bezier(.22,1,.36,1)' });
    setTimeout(() => { note.textContent = ''; }, 2200);
  });
  // Live preview the theme, persist only on Save.
  $('#setTheme').addEventListener('change', (e) => applyTheme(e.target.value));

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
    if (e.key === 'Escape') {
      if (!$('#updateModal').hidden) closeUpdateDialog();
      else if (!$('#settingsView').hidden) closeSettings();
      else closeModal();
    }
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
    if (DESKTOP) {
      const info = await window.ff.info().catch(() => null);
      if (info) {
        $('#verLabel').textContent = `v${info.version}`;
        $('#dataDirLabel').textContent = info.dataDir || '~/.funkforge';
      }
      const [updaterState, installedNotes] = await Promise.all([
        window.ff.updateStatus().catch(() => null),
        window.ff.takeUpdateNotes().catch(() => null),
      ]);
      if (updaterState) applyUpdateStatus(updaterState);
      if (installedNotes) {
        currentUpdateStatus = {
          ...currentUpdateStatus,
          ...installedNotes,
          phase: 'downloaded',
          currentVersion: info?.version || installedNotes.version,
        };
        showUpdateDialog('whats-new');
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
}

init();
