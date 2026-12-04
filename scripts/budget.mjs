// Бюджет размера веба (шаг 4.7): читает apps/web/dist после vite build, считает gzip/brotli, сверяет с budget.json.
// Превышение — таблица «было / стало / лимит» и exit 1. Успех обновляет «было» (budget.json → last).
// Демо-режим в прод-сборку не попадает: маркер DEMO_MARKER в JS — тоже провал.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const ROOT = path.resolve(import.meta.dirname, '..');
const DIST = path.join(ROOT, 'apps/web/dist');
const FILE = path.join(ROOT, 'budget.json');
export const DEMO_MARKER = '__KITYZ_DEMO_SCENES__';
const budget = JSON.parse(fs.readFileSync(FILE, 'utf8'));
if (!fs.existsSync(path.join(DIST, 'index.html'))) {
  console.error('apps/web/dist is missing: run `npm run build -w apps/web` first');
  process.exit(1);
}
const html = fs.readFileSync(path.join(DIST, 'index.html'), 'utf8');
const asset = (p) => path.join(DIST, p.replace(/^\//, ''));
const gz = (f) => zlib.gzipSync(fs.readFileSync(f), { level: 9 }).length;
const br = (f) => zlib.brotliCompressSync(fs.readFileSync(f)).length;
const assets = fs.readdirSync(path.join(DIST, 'assets')).map((f) => path.join(DIST, 'assets', f));
const js = assets.filter((f) => f.endsWith('.js'));
// первая загрузка: входной модуль и всё, что index.html предзагружает (modulepreload)
const first = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+\.js)"/g)].map((m) => asset(m[1]));
const css = assets.filter((f) => f.endsWith('.css'));
const cssText = css.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
const sum = (files, f) => files.reduce((n, x) => n + f(x), 0);
// чанк Notes (5.4) и всё, что он статически тянет сверх первой загрузки (редактор CodeMirror) — ленивый, ≤ 200 KB gz
function reach(entry, seen = new Set()) {
  if (seen.has(entry) || first.includes(entry)) return seen;
  seen.add(entry);
  for (const m of fs.readFileSync(entry, 'utf8').matchAll(/(?:from|import)\s*["']\.\/([^"']+\.js)["']/g)) reach(path.join(DIST, 'assets', m[1]), seen);
  return seen;
}
const notesEntry = js.filter((f) => /^notes-[\w-]+\.js$/.test(path.basename(f)));
const notes = [...new Set(notesEntry.flatMap((f) => [...reach(f)]))];
// чанк Activity (6.5) сверх первой загрузки — ≤ 60 KB gz
const activity = [...new Set(js.filter((f) => /^activity-[\w-]+\.js$/.test(path.basename(f))).flatMap((f) => [...reach(f)]))];

const now = {
  firstLoadJsGzip: sum(first, gz),
  totalJsGzip: sum(js, gz),
  cssGzip: sum(css, gz),
  startupFonts: new Set([...cssText.matchAll(/url\(([^)]+\.woff2)\)/g)].map((m) => m[1])).size,
  spriteSheets: sum(assets.filter((f) => /sheet-.*\.png$/.test(f)), (f) => fs.statSync(f).size),
  notesJsGzip: sum(notes, gz),
  activityJsGzip: sum(activity, gz),
};
if (!notes.length) console.warn('notes chunk not found (expected assets/notes-*.js)');
if (!activity.length) console.warn('activity chunk not found (expected assets/activity-*.js)');
const brotli = { firstLoadJsGzip: sum(first, br), totalJsGzip: sum(js, br), cssGzip: sum(css, br), notesJsGzip: sum(notes, br), activityJsGzip: sum(activity, br) };
const kb = (n, key) => (key === 'startupFonts' ? String(n) : `${(n / 1024).toFixed(1)} KB`);
const rows = Object.entries(budget.limits).map(([key, limit]) => ({
  key,
  was: budget.last[key] === undefined ? '—' : kb(budget.last[key], key),
  now: kb(now[key], key) + (brotli[key] ? ` (br ${kb(brotli[key], key)})` : ''),
  limit: kb(limit, key),
  ok: now[key] <= limit,
}));
console.table(rows.map(({ key, was, now: n, limit, ok }) => ({ metric: key, was, now: n, limit, status: ok ? 'ok' : 'OVER' })));
const demo = js.some((f) => fs.readFileSync(f, 'utf8').includes(DEMO_MARKER));
if (demo) console.error('demo scenes leaked into the production bundle');
if (demo || rows.some((r) => !r.ok)) process.exit(1);
fs.writeFileSync(FILE, `${JSON.stringify({ ...budget, last: now }, null, 2)}\n`);
