#!/usr/bin/env node
// Личный сканер (6.6): общие правила (config/scan-generic.yaml) + личный чёрный список вне репо + метаданные медиа.
// node scripts/scan-personal.mjs [--root dir] [--publish] [--generic-only] [--blocklist file] [--quiet]
//   без --root — файлы git ls-files текущего репо; с --root — все файлы папки (дерево публикации).
//   --publish: нет чёрного списка → отказ (код 2). Находка → код 1.
//   --public: только файлы публичного репо (allowlist минус denylist) — для CI приватного репо.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { ibanValid, steuerIdValid } from '../apps/orchestrator/src/legal/mask.ts';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MEDIA = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.mp4']);
const SKIP_DIRS = new Set(['.git', 'node_modules']);

// ---------- проверки общих правил ----------
const CHECKS = {
  ipv4(m) {
    const o = m.split('.').map(Number);
    if (o.some((x) => x > 255)) return false;
    const [a, b, c] = o;
    if (a === 127 || a === 255 || m === '0.0.0.0') return false;
    if ((a === 192 && b === 0 && c === 2) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)) return false;
    return true;
  },
  iban: (m) => ibanValid(m),
  tailnet: (m) => !/(^|\.)(example|tailnet)\.ts\.net$/i.test(m),
  steuerId: (m) => steuerIdValid(m),
  email(m) {
    const [user, domain] = m.toLowerCase().split('@');
    if (/(^|\.)example\.(com|org|net)$|\.(example|test|invalid|local|localhost)$/.test(domain)) return false;
    if (domain === 'users.noreply.github.com' || /^no-?reply$/.test(user) || user === 'git') return false;
    if (/\.(png|jpe?g|webp|gif|svg|ico)$/.test(domain)) return false; // icon@2x.png
    return true;
  },
};

export function loadGeneric(file = path.join(REPO, 'config/scan-generic.yaml')) {
  return YAML.parse(fs.readFileSync(file, 'utf8')).rules.map((r) => ({
    id: r.id,
    re: new RegExp(r.pattern, 'gu' + (r.flags ?? '')),
    check: r.check ? CHECKS[r.check] : null,
  }));
}

// ---------- транслитерация (для имён из чёрного списка) ----------
const RU = { а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya', і: 'i', ї: 'yi', є: 'ye', ґ: 'g' };
const LAT = [['shch', 'щ'], ['sch', 'щ'], ['zh', 'ж'], ['kh', 'х'], ['ts', 'ц'], ['ch', 'ч'], ['sh', 'ш'], ['yo', 'ё'], ['yu', 'ю'], ['ya', 'я'], ['ye', 'е'], ['a', 'а'], ['b', 'б'], ['c', 'к'], ['d', 'д'], ['e', 'е'], ['f', 'ф'], ['g', 'г'], ['h', 'х'], ['i', 'и'], ['j', 'й'], ['k', 'к'], ['l', 'л'], ['m', 'м'], ['n', 'н'], ['o', 'о'], ['p', 'п'], ['q', 'к'], ['r', 'р'], ['s', 'с'], ['t', 'т'], ['u', 'у'], ['v', 'в'], ['w', 'в'], ['x', 'кс'], ['y', 'и'], ['z', 'з']];

export function transliterate(term) {
  const t = term.toLowerCase();
  if (/[а-яёіїєґ]/.test(t)) return [...t].map((ch) => RU[ch] ?? ch).join('');
  if (!/^[a-z\s'-]+$/.test(t)) return null; // пути, номера, домены — без вариантов
  let out = '';
  for (let i = 0; i < t.length; ) {
    const hit = LAT.find(([l]) => t.startsWith(l, i));
    if (hit) { out += hit[1]; i += hit[0].length; } else out += t[i++];
  }
  return out;
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function loadBlocklist(file) {
  const terms = fs.readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  return terms.map((term, i) => {
    const variants = [term, transliterate(term)].filter((v) => v && v.length >= 3);
    const body = variants.map((v) => esc(v).replace(/\s+/g, '[\\s_-]+')).join('|');
    // своя граница слова: \b в JS не видит кириллицу
    return { id: `blocklist#${i + 1}`, re: new RegExp(`(?<![\\p{L}\\p{N}])(?:${body})(?![\\p{L}\\p{N}])`, 'giu'), check: null, personal: true };
  });
}

// ---------- исключения ----------
export function loadExceptions(file = path.join(REPO, 'config/scan-exceptions.yaml')) {
  const list = YAML.parse(fs.readFileSync(file, 'utf8'))?.exceptions ?? [];
  for (const [i, e] of list.entries()) {
    const has = (v) => typeof v === 'string' || (Array.isArray(v) && v.length > 0);
    if (!e?.path || !(has(e?.match) || has(e?.match_sha256))) throw new Error(`scan-exceptions #${i + 1}: нужны path и match (или match_sha256)`);
    if (!String(e.reason ?? '').trim()) throw new Error(`scan-exceptions #${i + 1} (${e.path}): нет причины (reason)`);
  }
  return list;
}

// match — точная строка или список; match_sha256 — sha256 точной строки (личное не повторяется в файле исключений)
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const excepted = (exceptions, file, match) =>
  exceptions.some((e) => e.path === file && ([e.match ?? []].flat().includes(match) || [e.match_sha256 ?? []].flat().includes(sha256(match))));

// ---------- текст ----------
export function scanText(text, file, rules, exceptions = []) {
  const out = [];
  const lineStarts = [0];
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) lineStarts.push(i + 1);
  const lineOf = (idx) => { let lo = 0, hi = lineStarts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lineStarts[mid] <= idx) lo = mid; else hi = mid - 1; } return lo + 1; };
  for (const r of rules) {
    r.re.lastIndex = 0;
    for (const m of text.matchAll(r.re)) {
      if (r.check && !r.check(m[0])) continue;
      if (excepted(exceptions, file, m[0])) continue;
      out.push({ file, line: lineOf(m.index), rule: r.id, match: m[0], personal: !!r.personal });
    }
  }
  return out;
}

// ---------- метаданные медиа ----------
const PNG_META = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf']);

export function mediaMeta(buf, ext) {
  const found = [];
  if (ext === '.png') {
    for (let p = 8; p + 8 <= buf.length; ) {
      const len = buf.readUInt32BE(p), type = buf.toString('latin1', p + 4, p + 8);
      if (PNG_META.has(type)) found.push(`PNG ${type}`);
      if (type === 'IEND') break;
      p += 12 + len;
    }
  } else if (ext === '.jpg' || ext === '.jpeg') {
    for (let p = 2; p + 4 <= buf.length && buf[p] === 0xff; ) {
      const marker = buf[p + 1];
      if (marker === 0xda || marker === 0xd9) break; // дальше сами данные
      const len = buf.readUInt16BE(p + 2);
      if (marker === 0xe1) found.push(buf.toString('latin1', p + 4, p + 8) === 'Exif' ? 'JPEG Exif' : 'JPEG XMP');
      else if (marker === 0xed) found.push('JPEG IPTC');
      else if (marker === 0xfe) found.push('JPEG comment');
      p += 2 + len;
    }
  } else if (ext === '.webp') {
    for (let p = 12; p + 8 <= buf.length; ) {
      const type = buf.toString('latin1', p, p + 4), len = buf.readUInt32LE(p + 4);
      if (type === 'EXIF' || type === 'XMP ') found.push(`WebP ${type.trim()}`);
      p += 8 + len + (len & 1);
    }
  } else if (ext === '.gif') {
    let p = 13;
    if (buf[10] & 0x80) p += 3 * 2 ** ((buf[10] & 7) + 1);
    const skipSub = () => { while (p < buf.length && buf[p] !== 0) p += buf[p] + 1; p++; };
    while (p < buf.length) {
      const b = buf[p];
      if (b === 0x3b) break;
      if (b === 0x2c) {
        const flags = buf[p + 9];
        p += 10;
        if (flags & 0x80) p += 3 * 2 ** ((flags & 7) + 1);
        p++; // LZW min code size
        skipSub();
      } else if (b === 0x21) {
        const label = buf[p + 1];
        if (label === 0xfe) found.push('GIF comment');
        if (label === 0xff && buf.toString('latin1', p + 3, p + 11) !== 'NETSCAPE') found.push(`GIF app ${buf.toString('latin1', p + 3, p + 11)}`);
        p += 2;
        skipSub();
      } else break;
    }
  } else if (ext === '.mp4') {
    const walk = (s, e) => {
      for (let p = s; p + 8 <= e; ) {
        let len = buf.readUInt32BE(p);
        const type = buf.toString('latin1', p + 4, p + 8);
        if (len === 1) len = Number(buf.readBigUInt64BE(p + 8));
        if (len < 8 || p + len > e) break;
        if (type === 'moov' || type === 'trak') walk(p + 8, p + len);
        else if (type === 'udta' || type === 'meta' || type === 'uuid') {
          const strings = buf.toString('latin1', p + 8, p + len).match(/[\x20-\x7e]{6,}/g) ?? [];
          found.push(`MP4 ${type}: ${strings.join(' ').slice(0, 120)}`);
        }
        p += len;
      }
    };
    walk(0, buf.length);
  }
  return found;
}

// ---------- glob ----------
/** Небольшой glob: ** — любые папки, * и ? — внутри имени, {a,b} — варианты. */
export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      i++;
      if (glob[i + 1] === '/') {
        i++;
        re += '(?:.*/)?';
      } else re += '.*';
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '{') {
      const end = glob.indexOf('}', i);
      re += `(?:${glob.slice(i + 1, end).split(',').map((s) => s.replace(/[.+^$()|[\]\\]/g, '\\$&').replaceAll('*', '[^/]*')).join('|')})`;
      i = end;
    } else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}
/** allowlist → denylist (с исключениями `!`); denylist сильнее. */
export function selectFiles(files, allow, deny) {
  const a = allow.map(globToRegExp);
  const d = deny.filter((p) => !p.startsWith('!')).map(globToRegExp);
  const keep = deny.filter((p) => p.startsWith('!')).map((p) => globToRegExp(p.slice(1)));
  return files.filter((f) => a.some((r) => r.test(f)) && (!d.some((r) => r.test(f)) || keep.some((r) => r.test(f))));
}

// ---------- обход ----------
export function listFiles(root, useGit) {
  if (useGit) return execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 }).split('\0').filter(Boolean);
  const out = [];
  const walk = (dir) => {
    for (const d of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = dir ? `${dir}/${d.name}` : d.name;
      if (d.isDirectory()) { if (!SKIP_DIRS.has(d.name)) walk(rel); } else out.push(rel);
    }
  };
  walk('');
  return out;
}

export function scanTree(root, { rules, exceptions = [], useGit = false, only = null }) {
  const findings = [];
  const all = listFiles(root, useGit);
  for (const file of only ? only(all) : all) {
    findings.push(...scanText(file, `${file} (имя файла)`, rules, exceptions).map((f) => ({ ...f, file, line: 0 })));
    const abs = path.join(root, file);
    let buf;
    try { buf = fs.readFileSync(abs); } catch { continue; } // удалённый, но ещё в индексе
    const ext = path.extname(file).toLowerCase();
    if (MEDIA.has(ext)) {
      for (const meta of mediaMeta(buf, ext)) if (!excepted(exceptions, file, meta)) findings.push({ file, line: 0, rule: 'media-meta', match: meta, personal: false });
      continue;
    }
    if (buf.subarray(0, 8000).includes(0)) continue; // прочие бинарные
    if (file === 'config/scan-exceptions.yaml') continue; // сами исключения: каждое с причиной, просматриваются при публикации
    findings.push(...scanText(buf.toString('utf8'), file, rules, exceptions));
  }
  return findings;
}

export function defaultBlocklist() {
  return process.env.KITYZ_BLOCKLIST || path.join(os.homedir(), '.config/kityz/personal-blocklist.txt');
}

// ---------- CLI ----------
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (name) => { const i = args.indexOf(name); return i === -1 ? null : args[i + 1]; };
  const root = opt('--root') ? path.resolve(opt('--root')) : REPO;
  const publish = args.includes('--publish');
  const rules = loadGeneric();
  if (!args.includes('--generic-only')) {
    const bl = opt('--blocklist') ?? defaultBlocklist();
    if (fs.existsSync(bl)) rules.push(...loadBlocklist(bl));
    else if (publish) { console.error(`scan-personal: нет чёрного списка ${bl} — публикация запрещена`); process.exit(2); }
    else console.warn(`scan-personal: нет чёрного списка ${bl} — только общие правила`);
  }
  let only = null;
  if (args.includes('--public')) {
    const list = (f) => fs.readFileSync(path.join(root, 'config', f), 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    only = (files) => selectFiles(files, list('public.allowlist'), list('public.denylist'));
  }
  const findings = scanTree(root, { rules, exceptions: loadExceptions(), useGit: !opt('--root'), only });
  if (!args.includes('--quiet')) {
    // личные совпадения не печатаем — только правило
    for (const f of findings) console.log(`${f.file}:${f.line}\t${f.rule}\t${f.personal ? '' : f.match}`);
  }
  console.error(`scan-personal: ${findings.length} находок`);
  process.exit(findings.length ? 1 : 0);
}
