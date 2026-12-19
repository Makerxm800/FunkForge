'use strict';
/**
 * Curated Engines & Tools for the Tools tab.
 *
 * This is deliberately NOT a second Discover: a small hand-picked set of the
 * engines/tools FNF players actually need (FPS Plus and friends), each
 * verified against its real official source on 2026-12-19:
 *
 *  - FPS Plus       GameBanana mod 44201 by Rozebud (v9.1.1, zip on GB)
 *  - Psych Engine   GameBanana mod 309789 by Shadow Mario (v1.0.4, GB files
 *                   for Windows/macOS/Linux; also ShadowMario/FNF-PsychEngine)
 *  - Codename Engine GameBanana mod 598553 by Nex_isDumb (v1.0.1, GB files
 *                   for Windows/macOS/Linux; also CodenameCrew/CodenameEngine)
 *  - Kade Engine    GameBanana mod 44291 by KadeDeveloper (1.6 .7z on GB;
 *                   KadeArchive/Kade-Engine latest release is 1.8)
 *  - Friday Night Funkin' (official V-Slice game) — distributed via the
 *    official itch.io page, so the card opens that page instead of
 *    pretending FunkForge can install it directly.
 *
 * Forever Engine was left out on purpose: it is discontinued and its
 * official download path could not be verified.
 *
 * GameBanana entries install through the exact same safe download/extract
 * flow as Discover mods, with live stats fetched fresh from GameBanana.
 * No download URLs or stats are hard-coded here — only the verified
 * GameBanana model/id, so files and numbers always come from the source.
 */

const CURATED_TOOLS = [
  {
    key: 'fps-plus',
    name: 'FPS Plus',
    blurb: 'High-FPS engine with better input, rebindable keys and mod support.',
    category: 'Engine',
    source: 'GameBanana',
    action: 'install',
    model: 'Mod',
    id: 44201,
    pageUrl: 'https://gamebanana.com/mods/44201',
  },
  {
    key: 'psych-engine',
    name: 'Psych Engine',
    blurb: 'The most popular FNF engine — Lua/HScript modding, huge mod library.',
    category: 'Engine',
    source: 'GameBanana',
    action: 'install',
    model: 'Mod',
    id: 309789,
    pageUrl: 'https://gamebanana.com/mods/309789',
  },
  {
    key: 'codename-engine',
    name: 'Codename Engine',
    blurb: 'Softcoding-first engine with full HScript support, successor to Yoshi Engine.',
    category: 'Engine',
    source: 'GameBanana',
    action: 'install',
    model: 'Mod',
    id: 598553,
    pageUrl: 'https://gamebanana.com/mods/598553',
  },
  {
    key: 'kade-engine',
    name: 'Kade Engine',
    blurb: 'Classic competitive engine rewrite with replays and quality-of-life fixes.',
    category: 'Engine',
    source: 'GameBanana',
    action: 'install',
    model: 'Mod',
    id: 44291,
    pageUrl: 'https://gamebanana.com/mods/44291',
  },
  {
    key: 'funkin-official',
    name: "Friday Night Funkin' (Official)",
    blurb: 'The official V-Slice game by The Funkin’ Crew — get it from their itch.io page.',
    category: 'Game',
    source: 'itch.io (official)',
    action: 'official-page',
    pageUrl: 'https://ninja-muffin24.itch.io/funkin',
    githubRepo: 'FunkinCrew/Funkin',
  },
];

function validateCuratedTools(list = CURATED_TOOLS) {
  const problems = [];
  const keys = new Set();
  for (const t of list) {
    if (!t.key || keys.has(t.key)) problems.push(`duplicate/missing key: ${t.key}`);
    keys.add(t.key);
    if (!t.name || !t.blurb || !t.category || !t.source) problems.push(`${t.key}: missing label fields`);
    if (!['Engine', 'Tool', 'Game'].includes(t.category)) problems.push(`${t.key}: bad category`);
    if (!['install', 'official-page'].includes(t.action)) problems.push(`${t.key}: bad action`);
    let url;
    try { url = new URL(t.pageUrl); } catch (_) { problems.push(`${t.key}: bad pageUrl`); continue; }
    if (url.protocol !== 'https:') problems.push(`${t.key}: pageUrl must be https`);
    if (t.action === 'install') {
      if (!['Mod', 'Tool', 'Sound'].includes(t.model)) problems.push(`${t.key}: bad model`);
      if (!Number.isInteger(t.id) || t.id <= 0) problems.push(`${t.key}: bad GameBanana id`);
      if (!/(^|\.)gamebanana\.com$/.test(url.hostname)) problems.push(`${t.key}: install source must be GameBanana`);
    }
  }
  return problems;
}

module.exports = { CURATED_TOOLS, validateCuratedTools };
