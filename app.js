/* Shelf: a personal offline novel reader.
   Novels and chapters live in IndexedDB on the device; settings and reading
   position live in localStorage. Nothing is sent anywhere. */
(() => {
'use strict';

const $ = (s, r = document) => r.querySelector(s);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

/* ---------------- Storage ---------------- */
const LS = {
  get(k, d) { try { const v = localStorage.getItem('shelf:' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('shelf:' + k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem('shelf:' + k); } catch {} },
};

function idbStore() {
  let dbp;
  const open = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open('shelf', 1);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains('novels')) db.createObjectStore('novels', { keyPath: 'id', autoIncrement: true });
      if (!db.objectStoreNames.contains('chapters')) db.createObjectStore('chapters', { keyPath: ['novelId', 'num'] });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
  const run = async (stores, mode, fn) => {
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction(stores, mode);
      let out;
      const req = fn(t);
      if (req && 'onsuccess' in req) req.onsuccess = () => { out = req.result; };
      t.oncomplete = () => res(out);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error || new Error('Storage write was cancelled'));
    });
  };
  return {
    allNovels: () => run(['novels'], 'readonly', t => t.objectStore('novels').getAll()),
    getNovel: id => run(['novels'], 'readonly', t => t.objectStore('novels').get(id)),
    putNovel: n => run(['novels'], 'readwrite', t => t.objectStore('novels').put(n)),
    getChapter: (id, num) => run(['chapters'], 'readonly', t => t.objectStore('chapters').get([id, num])),
    putChapters: (novel, list) => run(['novels', 'chapters'], 'readwrite', t => {
      const cs = t.objectStore('chapters');
      for (const c of list) cs.put(c);
      t.objectStore('novels').put(novel);
    }),
    clearChapters: id => run(['chapters'], 'readwrite', t => t.objectStore('chapters').delete(IDBKeyRange.bound([id, -Infinity], [id, Infinity]))),
    deleteNovel: id => run(['novels', 'chapters'], 'readwrite', t => {
      t.objectStore('chapters').delete(IDBKeyRange.bound([id, -Infinity], [id, Infinity]));
      t.objectStore('novels').delete(id);
    }),
  };
}
function memoryStore() { // used only if IndexedDB is unavailable
  const novels = new Map(), chapters = new Map(); let seq = 1;
  const clone = o => o && JSON.parse(JSON.stringify(o));
  return {
    memory: true,
    allNovels: async () => [...novels.values()].map(clone),
    getNovel: async id => clone(novels.get(id)),
    putNovel: async n => { if (n.id == null) n.id = seq++; novels.set(n.id, clone(n)); return n.id; },
    getChapter: async (id, num) => clone(chapters.get(id + ':' + num)),
    putChapters: async (n, list) => { for (const c of list) chapters.set(c.novelId + ':' + c.num, clone(c)); novels.set(n.id, clone(n)); },
    clearChapters: async id => { for (const k of [...chapters.keys()]) if (k.startsWith(id + ':')) chapters.delete(k); },
    deleteNovel: async id => { for (const k of [...chapters.keys()]) if (k.startsWith(id + ':')) chapters.delete(k); novels.delete(id); },
  };
}
// Use IndexedDB; fall back to memory only if the browser refuses it.
const DB = (() => {
  let impl;
  const pick = (async () => {
    try { if (!window.indexedDB) throw 0; const s = idbStore(); await s.allNovels(); impl = s; }
    catch { impl = memoryStore(); DB.memory = true; }
  })();
  const api = { memory: false };
  for (const m of ['allNovels', 'getNovel', 'putNovel', 'getChapter', 'putChapters', 'clearChapters', 'deleteNovel'])
    api[m] = async (...a) => { await pick; return impl[m](...a); };
  return api;
})();

/* ---------------- Parsing chapters ---------------- */
const RX_CH_NAME = /(?:chapter|chap|ch|episode|ep)[\s._#-]*(\d+(?:\.\d+)?)/i;
const RX_NUM = /\d+(?:\.\d+)?/;
const RX_HEAD = /^(?:chapter|chap\.?|ch\.?|episode|ep\.?|part|第)\s*[#.]?\s*[\dIVXLCivxlc一二三四五六七八九十百千零〇两]+/i;

function numFromName(base) {
  const m = base.match(RX_CH_NAME) || base.match(RX_NUM);
  return m ? parseFloat(m[1] || m[0]) : null;
}
function numFromText(text) {
  const first = text.slice(0, 300).split('\n').find(l => l.trim()) || '';
  const m = first.match(/(?:chapter|ch\.?|episode)\s*(\d+(?:\.\d+)?)/i) || first.match(/第\s*(\d+)/);
  return m ? parseFloat(m[1]) : null;
}
function decodeText(bytes) {
  if (bytes[0] === 0xFF && bytes[1] === 0xFE) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes[0] === 0xFE && bytes[1] === 0xFF) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^﻿/, ''); }
  catch {
    for (const enc of ['gb18030', 'windows-1252']) { try { return new TextDecoder(enc).decode(bytes); } catch {} }
    return new TextDecoder('utf-8').decode(bytes);
  }
}
function fmtNum(n) { return Number.isInteger(n) ? String(n) : String(+n.toFixed(2)); }
function splitTitle(text, num) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let i = 0; while (i < lines.length && !lines[i].trim()) i++;
  const first = (lines[i] || '').trim();
  if (first && first.length <= 160 && RX_HEAD.test(first)) return { title: first, body: lines.slice(i + 1).join('\n') };
  return { title: 'Chapter ' + fmtNum(num), body: lines.join('\n') };
}
const natural = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** Reads ZIP and .txt files and returns [{name, text}] for every chapter file found. */
async function readFiles(files) {
  const out = [];
  for (const file of files) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const isZip = bytes[0] === 0x50 && bytes[1] === 0x4B;
    if (isZip) {
      const entries = fflate.unzipSync(bytes, {
        filter: f => /\.txt$/i.test(f.name) && !/(^|\/)__MACOSX\//.test(f.name) && !/(^|\/)\._/.test(f.name),
      });
      const names = Object.keys(entries);
      if (!names.length) throw new Error(`No .txt chapters found inside ${file.name}`);
      for (const n of names) out.push({ name: n, zip: file.name, text: decodeText(entries[n]) });
    } else if (/\.txt$/i.test(file.name) || file.type === 'text/plain') {
      out.push({ name: file.name, zip: null, text: decodeText(bytes) });
    } else {
      throw new Error(`${file.name} is not a ZIP or .txt file`);
    }
  }
  return out;
}

/** Imports files into a novel. Chapters are ordered by the number in the file name,
    so a later ZIP (51-100) continues after an earlier one (1-50) whatever the import order. */
async function importFiles(novelId, files) {
  const novel = await DB.getNovel(novelId);
  if (!novel) throw new Error('Novel not found');
  const raw = await readFiles(files);
  const existing = new Map(novel.chapters.map(c => [c.num, c]));
  let maxNum = novel.chapters.reduce((m, c) => Math.max(m, c.num), 0);

  const numbered = [], unnumbered = [];
  for (const r of raw) {
    const base = r.name.split('/').pop().replace(/\.txt$/i, '');
    let num = numFromName(base);
    if (num == null) num = numFromText(r.text);
    (num == null ? unnumbered : numbered).push({ ...r, base, num });
  }
  for (const r of numbered) maxNum = Math.max(maxNum, r.num);
  unnumbered.sort((a, b) => natural.compare(a.name, b.name));
  for (const r of unnumbered) r.num = ++maxNum;

  const seen = new Set(); let added = 0, replaced = 0;
  const records = [];
  for (const r of [...numbered, ...unnumbered]) {
    if (seen.has(r.num)) continue; // duplicate number inside one import: keep the first
    seen.add(r.num);
    const { title, body } = splitTitle(r.text, r.num);
    records.push({ novelId, num: r.num, title, text: body });
    if (existing.has(r.num)) replaced++; else added++;
    existing.set(r.num, { num: r.num, title, len: body.length });
  }
  novel.chapters = [...existing.values()].sort((a, b) => a.num - b.num);
  novel.updated = Date.now();
  await DB.putChapters(novel, records);
  return { added, replaced, total: novel.chapters.length, novel };
}

/* ---------------- Settings & themes ---------------- */
const THEMES = {
  paper: { name: 'Paper', bg: '#f6f1e7', fg: '#2b2620', muted: '#7a6f61', card: '#fffaf0', line: '#e3d9c6', accent: '#9a4b2b' },
  white: { name: 'White', bg: '#ffffff', fg: '#1d1d1f', muted: '#6e6e73', card: '#f6f6f7', line: '#e4e4e7', accent: '#2f5fd0' },
  sepia: { name: 'Sepia', bg: '#ecdcbc', fg: '#4a3520', muted: '#7d6446', card: '#f3e6cb', line: '#d6c19a', accent: '#8a4b1e' },
  sage:  { name: 'Sage',  bg: '#dfe8dc', fg: '#22312a', muted: '#5b6e62', card: '#ebf1e8', line: '#c4d3c0', accent: '#3d6b4f' },
  night: { name: 'Night', bg: '#17191e', fg: '#d8d4cc', muted: '#8c877e', card: '#20232a', line: '#2f333b', accent: '#e0915e' },
  black: { name: 'Black', bg: '#000000', fg: '#b9b6ae', muted: '#77746d', card: '#111111', line: '#222222', accent: '#d08a55' },
  custom:{ name: 'Custom' },
};
const FONTS = {
  literata: { name: 'Literata', css: '"Literata",Georgia,"Noto Serif",serif' },
  serif:    { name: 'Serif',    css: 'Georgia,"Noto Serif","Times New Roman",serif' },
  sans:     { name: 'Sans',     css: 'system-ui,Roboto,"Noto Sans","Segoe UI",sans-serif' },
  mono:     { name: 'Mono',     css: 'ui-monospace,"Roboto Mono","Droid Sans Mono",monospace' },
};
const DEFAULTS = { theme: 'paper', fontSize: 19, lineHeight: 1.7, paraSpace: 0.9, margin: 20, font: 'literata', align: 'left',
  customBg: '#1e2a24', customFg: '#d9e4d4', keepAwake: false, tapTurn: true };
let S = { ...DEFAULTS, ...LS.get('settings', {}) };

const hex2rgb = h => { const n = parseInt(h.slice(1), 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; };
const rgb2hex = a => '#' + a.map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
const mix = (a, b, t) => { const x = hex2rgb(a), y = hex2rgb(b); return rgb2hex(x.map((v, i) => v + (y[i] - v) * t)); };
const lum = h => { const [r, g, b] = hex2rgb(h).map(v => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }); return .2126 * r + .7152 * g + .0722 * b; };

function themeColors() {
  if (S.theme !== 'custom') return THEMES[S.theme] || THEMES.paper;
  const bg = S.customBg, fg = S.customFg, dark = lum(bg) < .35;
  return { bg, fg, muted: mix(fg, bg, .4), card: mix(bg, fg, .05), line: mix(bg, fg, .14), accent: dark ? '#e0915e' : '#9a4b2b' };
}
function applySettings() {
  const t = themeColors(), r = document.documentElement.style;
  r.setProperty('--bg', t.bg); r.setProperty('--fg', t.fg); r.setProperty('--muted', t.muted);
  r.setProperty('--card', t.card); r.setProperty('--line', t.line); r.setProperty('--accent', t.accent);
  r.setProperty('--accent-ink', lum(t.accent) > .45 ? '#111' : '#fff');
  r.setProperty('--fs', S.fontSize + 'px'); r.setProperty('--lh', S.lineHeight); r.setProperty('--ps', S.paraSpace + 'em');
  r.setProperty('--mx', S.margin + 'px'); r.setProperty('--font', (FONTS[S.font] || FONTS.literata).css); r.setProperty('--align', S.align);
  document.documentElement.style.colorScheme = lum(t.bg) < .35 ? 'dark' : 'light';
  const meta = $('#themeColor'); if (meta) meta.content = t.bg;
  LS.set('settings', S);
  syncSettingsUI();
  updateWakeLock();
}

function buildSettingsUI() {
  const sw = $('#theme-swatches');
  for (const [k, t] of Object.entries(THEMES)) {
    const b = el('button', 'swatch', 'Aa'); b.type = 'button'; b.dataset.theme = k; b.title = t.name; b.setAttribute('aria-label', t.name + ' theme');
    if (k === 'custom') b.style.background = 'conic-gradient(#e9c46a,#e76f51,#6a4c93,#2a9d8f,#e9c46a)';
    else { b.style.background = t.bg; b.style.color = t.fg; }
    b.onclick = () => { S.theme = k; applySettings(); };
    sw.append(b);
  }
  const fc = $('#font-choices');
  for (const [k, f] of Object.entries(FONTS)) {
    const b = el('button', 'chip', f.name); b.type = 'button'; b.dataset.font = k; b.style.fontFamily = f.css;
    b.onclick = () => { S.font = k; applySettings(); };
    fc.append(b);
  }
  const ac = $('#align-choices');
  for (const [k, n] of [['left', 'Left'], ['justify', 'Justified']]) {
    const b = el('button', 'chip', n); b.type = 'button'; b.dataset.align = k;
    b.onclick = () => { S.align = k; applySettings(); };
    ac.append(b);
  }
  const ranges = { 'font-size': 'fontSize', 'line-height': 'lineHeight', 'para-space': 'paraSpace', 'margin': 'margin' };
  for (const [id, key] of Object.entries(ranges)) $('#' + id).addEventListener('input', e => { S[key] = parseFloat(e.target.value); applySettings(); });
  document.querySelectorAll('[data-step]').forEach(b => b.onclick = () => {
    const [id, d] = b.dataset.step.split(':'), inp = $('#' + id), key = ranges[id];
    S[key] = Math.min(+inp.max, Math.max(+inp.min, S[key] + parseFloat(d))); applySettings();
  });
  $('#custom-bg').addEventListener('input', e => { S.customBg = e.target.value; S.theme = 'custom'; applySettings(); });
  $('#custom-fg').addEventListener('input', e => { S.customFg = e.target.value; S.theme = 'custom'; applySettings(); });
  $('#keep-awake').onchange = e => { S.keepAwake = e.target.checked; applySettings(); };
  $('#tap-turn').onchange = e => { S.tapTurn = e.target.checked; applySettings(); };
  $('#reset-settings').onclick = () => { S = { ...DEFAULTS }; applySettings(); };
  $('#close-settings').onclick = closeSettings;
  $('#sheet-backdrop').onclick = closeSettings;
  $('#reader-settings').onclick = openSettings;
  $('#lib-settings').onclick = openSettings;
}
function syncSettingsUI() {
  if (!$('#theme-swatches').children.length) return;
  document.querySelectorAll('[data-theme]').forEach(b => b.setAttribute('aria-pressed', b.dataset.theme === S.theme));
  document.querySelectorAll('[data-font]').forEach(b => b.setAttribute('aria-pressed', b.dataset.font === S.font));
  document.querySelectorAll('[data-align]').forEach(b => b.setAttribute('aria-pressed', b.dataset.align === S.align));
  $('#font-size').value = S.fontSize; $('#font-size-out').textContent = S.fontSize + 'px';
  $('#line-height').value = S.lineHeight; $('#line-height-out').textContent = (+S.lineHeight).toFixed(2);
  $('#para-space').value = S.paraSpace; $('#para-space-out').textContent = (+S.paraSpace).toFixed(1);
  $('#margin').value = S.margin; $('#margin-out').textContent = S.margin + 'px';
  $('#custom-bg').value = S.customBg; $('#custom-fg').value = S.customFg;
  $('#keep-awake').checked = S.keepAwake; $('#tap-turn').checked = S.tapTurn;
}
function openSettings() { $('#settings-sheet').hidden = false; $('#sheet-backdrop').hidden = false; }
function closeSettings() { $('#settings-sheet').hidden = true; $('#sheet-backdrop').hidden = true; }

let wakeLock = null;
async function updateWakeLock() {
  const want = S.keepAwake && current.view === 'reader' && document.visibilityState === 'visible';
  try {
    if (want && !wakeLock && navigator.wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener?.('release', () => { wakeLock = null; }); }
    else if (!want && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch { wakeLock = null; }
}

/* ---------------- UI helpers ---------------- */
let toastTimer;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
}
const hue = s => { let h = 0; for (const c of s) h = (h * 31 + c.codePointAt(0)) % 360; return h; };
const posKey = id => 'pos:' + id;
const getPos = id => LS.get(posKey(id), null);

function gapsOf(chs) {
  const ints = chs.map(c => c.num).filter(Number.isInteger);
  if (ints.length < 2) return [];
  const set = new Set(ints), gaps = [];
  const lo = Math.min(...ints), hi = Math.max(...ints);
  let start = null;
  for (let n = lo; n <= hi; n++) {
    if (!set.has(n)) { if (start == null) start = n; }
    else if (start != null) { gaps.push([start, n - 1]); start = null; }
  }
  return gaps;
}
const rangeText = ([a, b]) => a === b ? String(a) : `${a} to ${b}`;

/* ---------------- Views ---------------- */
const current = { view: null, novel: null, num: null };
function show(view) {
  for (const v of ['library', 'novel', 'reader']) $('#view-' + v).hidden = v !== view;
  current.view = view;
  $('#novel-menu').hidden = true;
  updateWakeLock();
}

async function renderLibrary() {
  show('library');
  document.title = 'Shelf';
  const novels = (await DB.allNovels()).sort((a, b) => (LS.get('opened:' + b.id, 0) || b.updated || 0) - (LS.get('opened:' + a.id, 0) || a.updated || 0));
  const list = $('#novel-list'); list.textContent = '';
  for (const n of novels) {
    const li = el('li', 'novel'); li.tabIndex = 0; li.setAttribute('role', 'link');
    const spine = el('div', 'spine', (n.title.trim()[0] || '?').toUpperCase());
    spine.style.background = `hsl(${hue(n.title)} 38% 38%)`;
    const body = el('div'); body.style.flex = '1';
    body.append(el('h3', null, n.title));
    const pos = getPos(n.id), count = n.chapters.length;
    const idx = pos ? n.chapters.findIndex(c => c.num === pos.num) : -1;
    body.append(el('p', null, count ? `${count} chapter${count === 1 ? '' : 's'}` + (idx >= 0 ? ` · reading chapter ${fmtNum(pos.num)}` : '') : 'No chapters yet'));
    const bar = el('div', 'bar'), fill = el('i'); fill.style.width = (count && idx >= 0 ? ((idx + 1) / count) * 100 : 0) + '%'; bar.append(fill); body.append(bar);
    li.append(spine, body);
    const go = () => { nav('#n/' + n.id); };
    li.onclick = go; li.onkeydown = e => { if (e.key === 'Enter') go(); };
    list.append(li);
  }
  $('#lib-empty').hidden = novels.length > 0;
  storageNote();
}
async function storageNote() {
  const note = $('#storage-note');
  if (DB.memory) { note.textContent = 'Storage is unavailable here, so books will be lost when you close this page.'; return; }
  try {
    const persisted = navigator.storage?.persisted ? await navigator.storage.persisted() : false;
    const est = navigator.storage?.estimate ? await navigator.storage.estimate() : null;
    const mb = est ? (est.usage / 1048576).toFixed(1) : null;
    note.textContent = (mb ? `${mb} MB stored on this phone. ` : '') + (persisted ? 'Protected from automatic clean-up.' : 'Everything stays on this device.');
  } catch { note.textContent = ''; }
}

async function renderNovel(id) {
  const n = await DB.getNovel(id);
  if (!n) { nav('#', true); return; }
  current.novel = n;
  show('novel');
  document.title = n.title + ' · Shelf';
  $('#novel-title').textContent = n.title;
  const count = n.chapters.length, pos = getPos(id);
  const first = n.chapters[0], last = n.chapters[count - 1];
  let summary = count ? `${count} chapter${count === 1 ? '' : 's'}, ${fmtNum(first.num)} to ${fmtNum(last.num)}.` : 'No chapters yet. Import the ZIP files for this novel, in any order.';
  const gaps = gapsOf(n.chapters);
  if (gaps.length) summary += ` Missing ${gaps.slice(0, 3).map(rangeText).join(', ')}${gaps.length > 3 ? ` and ${gaps.length - 3} more gaps` : ''}.`;
  $('#novel-summary').textContent = summary;
  const cont = $('#continue-btn');
  const posValid = pos && n.chapters.some(c => c.num === pos.num);
  cont.disabled = !count;
  cont.textContent = posValid ? `Continue chapter ${fmtNum(pos.num)}` : 'Start reading';
  cont.onclick = () => { if (count) nav(`#r/${id}/${posValid ? pos.num : first.num}`); };
  renderChapterList(n, $('#chapter-filter').value);
}
function renderChapterList(n, filter = '') {
  const ol = $('#chapter-list'); ol.textContent = '';
  const pos = getPos(n.id), q = filter.trim().toLowerCase();
  let items = n.chapters;
  if (q) items = items.filter(c => fmtNum(c.num).startsWith(q) || c.title.toLowerCase().includes(q));
  const frag = document.createDocumentFragment();
  for (const c of items) {
    const li = el('li'); li.id = 'ch-' + c.num;
    if (pos && c.num === pos.num) li.className = 'current'; else if (pos && c.num < pos.num) li.className = 'read';
    const b = el('button'); b.type = 'button';
    b.append(el('span', 'num', fmtNum(c.num)), el('span', 'ct', c.title));
    b.onclick = () => nav(`#r/${n.id}/${c.num}`);
    li.append(b); frag.append(li);
  }
  ol.append(frag);
  ol.hidden = !items.length;
}

async function renderReader(id, num) {
  const n = await DB.getNovel(id);
  if (!n) { nav('#', true); return; }
  current.novel = n;
  const idx = n.chapters.findIndex(c => c.num === num);
  if (idx < 0) { nav('#n/' + id, true); return; }
  const ch = await DB.getChapter(id, num);
  show('reader');
  current.num = num;
  LS.set('opened:' + id, Date.now());
  document.title = `${ch.title} · ${n.title}`;
  $('#reader-novel').textContent = n.title;
  $('#reader-chapter').textContent = ch.title;
  $('#reader-pos').textContent = `${idx + 1} of ${n.chapters.length}`;
  const art = $('#reader-text'); art.textContent = '';
  art.append(el('h2', null, ch.title));
  const frag = document.createDocumentFragment();
  for (const line of ch.text.split('\n')) { const t = line.trim(); if (t) frag.append(el('p', null, t)); }
  art.append(frag);
  const prev = n.chapters[idx - 1], next = n.chapters[idx + 1];
  for (const b of [$('#prev-btn'), $('#prev-end')]) { b.disabled = !prev; b.onclick = () => prev && goChapter(prev.num); }
  for (const b of [$('#next-btn'), $('#next-end')]) { b.disabled = !next; b.onclick = () => next && goChapter(next.num); }
  $('#next-end').textContent = next ? 'Next chapter' : 'Last chapter imported';
  $('#view-reader').classList.remove('chrome-hidden');
  const pos = getPos(id);
  const frac = pos && pos.num === num ? pos.frac || 0 : 0;
  LS.set(posKey(id), { num, frac });
  const restore = () => { const max = document.documentElement.scrollHeight - innerHeight; window.scrollTo(0, frac > 0 ? frac * max : 0); updateProgress(); };
  restore();
  requestAnimationFrame(restore);
  if (document.fonts?.ready) document.fonts.ready.then(() => { if (current.num === num && frac > 0) restore(); });
  art.focus({ preventScroll: true });
}
function goChapter(num) {
  if (!current.novel) return;
  LS.set(posKey(current.novel.id), { num, frac: 0 });
  nav(`#r/${current.novel.id}/${num}`, true); // replace so Back returns to the novel page
}
function updateProgress() {
  const max = document.documentElement.scrollHeight - innerHeight;
  const frac = max > 0 ? Math.min(1, Math.max(0, scrollY / max)) : 1;
  $('#reader-progress').style.width = (frac * 100).toFixed(1) + '%';
  return frac;
}

/* Reader behaviour: save position, hide bars while scrolling down, tap zones, keys */
let lastY = 0, saveTimer = null;
function savePosition() {
  if (current.view !== 'reader' || !current.novel) return;
  LS.set(posKey(current.novel.id), { num: current.num, frac: updateProgress() });
}
window.addEventListener('scroll', () => {
  if (current.view !== 'reader') return;
  const y = scrollY, view = $('#view-reader'), max = document.documentElement.scrollHeight - innerHeight;
  if (y > lastY + 8 && y > 80) view.classList.add('chrome-hidden');
  else if (y < lastY - 8 || y >= max - 4) view.classList.remove('chrome-hidden');
  lastY = y;
  updateProgress();
  clearTimeout(saveTimer); saveTimer = setTimeout(savePosition, 300);
}, { passive: true });
document.addEventListener('visibilitychange', () => { savePosition(); updateWakeLock(); });
window.addEventListener('pagehide', savePosition);

$('#reader-text').addEventListener('click', e => {
  if (getSelection && String(getSelection()).length) return;
  const w = innerWidth, x = e.clientX;
  if (S.tapTurn && x < w * 0.18) { $('#prev-btn').click(); return; }
  if (S.tapTurn && x > w * 0.82) { $('#next-btn').click(); return; }
  $('#view-reader').classList.toggle('chrome-hidden');
});
document.addEventListener('keydown', e => {
  if (current.view !== 'reader' || e.target.matches?.('input,textarea')) return;
  if (e.key === 'ArrowLeft') $('#prev-btn').click();
  else if (e.key === 'ArrowRight') $('#next-btn').click();
});
$('#jump-btn').onclick = () => { if (current.novel) back('#n/' + current.novel.id); };

/* ---------------- Actions ---------------- */
$('#new-novel-form').addEventListener('submit', async e => {
  e.preventDefault();
  const inp = $('#new-novel-title'), title = inp.value.trim();
  if (!title) return;
  const id = await DB.putNovel({ title, chapters: [], created: Date.now(), updated: Date.now() });
  inp.value = '';
  nav('#n/' + id);
});

$('#zip-input').addEventListener('change', async e => {
  const files = [...e.target.files]; e.target.value = '';
  if (!files.length || !current.novel) return;
  const st = $('#import-status'); st.classList.remove('err');
  st.textContent = `Importing ${files.length} file${files.length === 1 ? '' : 's'}…`;
  try {
    const r = await importFiles(current.novel.id, files);
    st.textContent = `Added ${r.added} chapter${r.added === 1 ? '' : 's'}` + (r.replaced ? `, replaced ${r.replaced}` : '') + `. ${r.total} in total.`;
    try { await navigator.storage?.persist?.(); } catch {}
    current.novel = r.novel;
    renderNovel(current.novel.id);
  } catch (err) {
    st.classList.add('err');
    st.textContent = 'Import failed: ' + (err && err.message ? err.message : err);
  }
});

$('#chapter-filter').addEventListener('input', e => current.novel && renderChapterList(current.novel, e.target.value));
$('#chapter-filter').addEventListener('keydown', e => {
  if (e.key !== 'Enter' || !current.novel) return;
  const n = parseFloat(e.target.value), c = current.novel.chapters.find(c => c.num === n);
  if (c) nav(`#r/${current.novel.id}/${c.num}`);
});

$('#novel-menu-btn').onclick = e => { e.stopPropagation(); $('#novel-menu').hidden = !$('#novel-menu').hidden; };
document.addEventListener('click', e => { if (!e.target.closest('#novel-menu')) $('#novel-menu').hidden = true; });
$('#novel-menu').addEventListener('click', async e => {
  const act = e.target.dataset.act, n = current.novel;
  if (!act || !n) return;
  $('#novel-menu').hidden = true;
  if (act === 'rename') {
    const t = prompt('Novel title', n.title);
    if (t && t.trim()) { n.title = t.trim(); await DB.putNovel(n); renderNovel(n.id); }
  } else if (act === 'clear') {
    if (!confirm(`Remove all ${n.chapters.length} chapters from “${n.title}”? Your reading position is kept.`)) return;
    await DB.clearChapters(n.id); n.chapters = []; await DB.putNovel(n); renderNovel(n.id); toast('Chapters removed');
  } else if (act === 'delete') {
    if (!confirm(`Delete “${n.title}” and all its chapters from this phone?`)) return;
    await DB.deleteNovel(n.id); LS.del(posKey(n.id)); LS.del('opened:' + n.id); current.novel = null; back('#'); toast('Novel deleted');
  }
});
document.querySelectorAll('[data-back]').forEach(b => b.onclick = () => {
  if (current.view === 'reader' && current.novel) back('#n/' + current.novel.id); else back('#');
});

/* ---------------- Router ---------------- */
async function route() {
  savePosition();
  closeSettings();
  const h = location.hash.slice(1).split('/');
  try {
    if (h[0] === 'n' && h[1]) await renderNovel(+h[1]);
    else if (h[0] === 'r' && h[1] && h[2]) await renderReader(+h[1], parseFloat(h[2]));
    else await renderLibrary();
  } catch (err) {
    console.error(err); toast('Something went wrong: ' + (err.message || err));
  }
}
const norm = h => (h && h !== '#' ? h : '#');
const stack = [norm(location.hash)];
function nav(h, replace) {
  h = norm(h);
  if (replace) { stack[stack.length - 1] = h; if (h === '#') { history.replaceState(null, '', location.pathname + location.search); route(); } else location.replace(h); }
  else { stack.push(h); location.hash = h; }
}
function back(target) {
  target = norm(target);
  if (stack.length > 1 && stack[stack.length - 2] === target) history.back();
  else nav(target, true);
}
window.addEventListener('hashchange', () => {
  const h = norm(location.hash);
  if (stack.length > 1 && stack[stack.length - 2] === h) stack.pop();
  else if (stack[stack.length - 1] !== h) stack.push(h);
  route();
});

buildSettingsUI();
applySettings();
const ready = route();

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

window.__shelf = { DB, importFiles, readFiles, numFromName, splitTitle, gapsOf, settings: () => S, ready, route, current };
})();
