#!/usr/bin/env node
// Copy gate for the site: no Arabic-Indic digits, no Egyptian colloquial.
//
//   node scripts/check-copy.mjs                 # scan the repo (default)
//   node scripts/check-copy.mjs --live URL      # scan what users actually get
//   node scripts/check-copy.mjs --list          # print the cleared entries
//
// Arabic-Indic digits are a hard error with no allowlist: every digit is 0-9.
// Colloquial markers are flagged for a human. A flag is cleared only by an
// explicit entry in scripts/copy-allowlist.json naming the file, the marker and
// the exact text that makes it legitimate («مش» inside «المشكلة»). Nothing is
// ignored silently: an uncleared hit fails the run, and the deploy with it.
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const MARKERS = ['إزاي', 'ازاي', 'مفيش', 'مش', 'عشان', 'كده', 'كدا', 'ده', 'دي', 'دول', 'لسه', 'برضه', 'خلاص', 'يلا', 'معلش', 'النهاردة', 'امبارح', 'عايز', 'عاوز', 'بتاع', 'حاجة', 'كمان', 'بقى', 'خلي', 'هتلاقي', 'مقدرش', 'كمل', 'أهو'];
const DIGITS = /[\u0660-\u0669]/;
const SCAN_DIRS = ['frontend', 'src', 'migrations'];
const SCAN_FILES = ['wrangler.toml'];
const SKIP_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.ico', '.woff', '.woff2', '.ttf', '.pdf', '.zip', '.gz', '.pack', '.idx']);
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '.github', 'tests']);
const LIVE_PAGES = ['/', '/market', '/market-product', '/market-new', '/market-order', '/p2p-market', '/wallet', '/staking', '/token-explorer', '/coin-data', '/kyc-dashboard', '/witness-dashboard', '/witness-desk', '/transfer', '/profile', '/settings', '/login', '/register', '/faq', '/terms', '/privacy', '/dispute', '/order-detail', '/whitepaper-one-pager', '/404.html'];
const LIVE_ASSETS = ['/locales/ar.json', '/locales/en.json', '/locales/fr.json', '/locales/tr.json', '/locales/ur.json', '/locales/id.json', '/js/market.js', '/js/i18n.js', '/js/admin-dashboard.js', '/sw.js'];

const args = process.argv.slice(2);
const liveIdx = args.indexOf('--live');
const LIVE = liveIdx >= 0 ? (args[liveIdx + 1] || '').replace(/\/+$/, '') : '';
const LIST = args.includes('--list');

function loadAllowlist() {
  const p = path.join(ROOT, 'scripts', 'copy-allowlist.json');
  if (!fs.existsSync(p)) return [];
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { console.error('allowlist is not valid JSON:', e.message); process.exit(2); }
}
const allow = loadAllowlist();

function cleared(file, marker, line) {
  return allow.find((a) => (a.file === '*' || a.file === file || file.endsWith('/' + a.file)) && a.marker === marker && line.includes(a.contains));
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (!SKIP_EXT.has(path.extname(entry.name).toLowerCase())) out.push(full);
  }
  return out;
}

const hits = [];
const clearedHits = [];
function scanText(file, text) {
  const lines = String(text).split('\n');
  lines.forEach((line, i) => {
    if (DIGITS.test(line)) hits.push({ file, line: i + 1, marker: '٠-٩', text: line.trim().slice(0, 200), hard: true });
    for (const m of MARKERS) {
      if (!line.includes(m)) continue;
      const ok = cleared(file, m, line);
      const rec = { file, line: i + 1, marker: m, text: line.trim().slice(0, 200) };
      if (ok) clearedHits.push({ ...rec, why: ok.why || 'cleared' });
      else hits.push(rec);
    }
  });
}

async function scanLive(base) {
  for (const p of [...LIVE_PAGES, ...LIVE_ASSETS]) {
    try {
      const res = await fetch(base + p, { headers: { 'cache-control': 'no-cache' } });
      if (!res.ok) { console.error(`live ${p} -> HTTP ${res.status}`); continue; }
      const text = await res.text();
      scanText(`live:${p}`, text);
      const flat = text.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
      if (flat !== text) scanText(`live:${p} (text)`, flat);
    } catch (e) {
      console.error(`live ${p} -> ${e.message}`);
      hits.push({ file: `live:${p}`, line: 0, marker: 'FETCH', text: e.message });
    }
  }
}

if (LIST) {
  for (const a of allow) console.log(`${a.file} · ${a.marker} · «${a.contains}» — ${a.why || ''}`);
  process.exit(0);
}

if (LIVE) {
  console.log(`scanning ${LIVE} (what users see)`);
  await scanLive(LIVE);
} else {
  console.log('scanning the repo');
  for (const d of SCAN_DIRS) {
    const dir = path.join(ROOT, d);
    if (fs.existsSync(dir)) for (const f of walk(dir)) scanText(path.relative(ROOT, f), fs.readFileSync(f, 'utf8'));
  }
  for (const f of SCAN_FILES) {
    const p = path.join(ROOT, f);
    if (fs.existsSync(p)) scanText(f, fs.readFileSync(p, 'utf8'));
  }
}

const byMarker = {};
for (const h of hits) byMarker[h.marker] = (byMarker[h.marker] || 0) + 1;
console.log(`\n${hits.length} uncleared hit(s) in ${new Set(hits.map((h) => h.file)).size} file(s)`);
for (const [m, c] of Object.entries(byMarker).sort((a, b) => b[1] - a[1])) console.log(`  ${m}: ${c}`);
if (clearedHits.length) {
  console.log(`\n${clearedHits.length} cleared by scripts/copy-allowlist.json`);
  for (const h of clearedHits) console.log(`  ok ${h.file}:${h.line} «${h.marker}» — ${h.why}`);
}
if (hits.length) {
  console.log('\n--- hits ---');
  for (const h of hits) console.log(`${h.file}:${h.line}  [${h.marker}]  ${h.text}`);
  console.log('\nFAIL: فصحى only and 0-9 digits only. Fix the text, or clear a legitimate word by adding it to scripts/copy-allowlist.json with a reason.');
  process.exit(1);
}
console.log('\nOK: no Arabic-Indic digits and no uncleared colloquial markers.');
