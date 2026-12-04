// VaultStore (5.1): единственный путь между агентами/приложением и vault. Безопасные пути (нормализация, без symlink и
// junction по цепочке, realpath внутри корня), атомарная запись (temp → fsync → rename) с сохранением формата файла,
// ifHash против затирания, FTS-индекс, аудит, watcher (правки Obsidian и git → индекс и /ui vault.changed).
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { AGENT_LOG, logLine, normalizeVaultPath, parseLinks, toLocal, type ZoneHit, type Zones } from '@kityz/core';
import type { Db } from '../db.ts';

export interface VaultOptions {
  root: string;
  db: Db;
  zones: Zones;
  maxReadKb?: number;
  tz: () => string;
  broadcast: (type: string, data: unknown) => void;
  /** После каждой записи (git-синхронизация копит их и коммитит). */
  onWrite?: (who: string) => void;
  now?: () => number;
  /** Тесты: оборвать запись перед rename. */
  beforeRename?: () => void;
  /** VAULT_MODE (5.8): readonly — никаких записей ни от кого; propose-only ограничивает агентов (vault/agent.ts). */
  mode?: () => VaultMode;
}
export type VaultMode = 'normal' | 'propose-only' | 'readonly';

export interface VaultEntry {
  name: string;
  path: string;
  type: 'dir' | 'file';
  size: number;
  mtime: string;
  zone: string;
}
export interface VaultFile {
  path: string;
  zone: string;
  mtime: string;
  size: number;
  binary: boolean;
  hash: string;
  content: string | null;
  frontmatter: Record<string, unknown> | null;
}

const TEXT = /\.(md|txt|base)$/i;
const INDEXED = /\.(md|txt)$/i;
const TMP = /\.kityz-[0-9a-f]{8}\.tmp$/;
export const MAX_WRITE = 512 * 1024;
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const fail = (message: string, statusCode: number, extra: object = {}) => Object.assign(new Error(message), { statusCode, ...extra });
export const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const decode = (b: Buffer) => (b.subarray(0, 3).equals(BOM) ? b.subarray(3) : b).toString('utf8');
export const zoneKey = (h: ZoneHit) => (h.zone === 'agent_home' ? `agent_home:${h.owner}` : h.zone);

/** Frontmatter для ответа (YAML); при записи файл не переформатируется. */
export function frontmatter(text: string): Record<string, unknown> | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!m) return null;
  try {
    const v = parseYaml(m[1]!, { logLevel: 'error' }) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
const body = (text: string) => text.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '');
/** aliases из frontmatter: список или строка. */
export const aliasesOf = (text: string): string[] => {
  const fm = frontmatter(text);
  const a = fm?.aliases ?? fm?.alias;
  return (Array.isArray(a) ? a : typeof a === 'string' ? [a] : []).filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim());
};
const titleOf = (rel: string, text: string) => {
  const t = frontmatter(text)?.title;
  return typeof t === 'string' && t.trim() ? t.trim() : (/^#\s+(.+)$/m.exec(body(text))?.[1]?.trim() ?? path.posix.basename(rel).replace(/\.(md|txt)$/i, ''));
};

/**
 * Формат файла сохраняется: BOM — если был; окончания строк — если клиент прислал без \r, а файл был целиком CRLF;
 * финальный перевод строки — если был. Совпадает с текущим текстом — те же байты (no-op для 5.4).
 */
export function keepFormat(cur: Buffer | null, content: string): Buffer {
  let t = content.replace(/^﻿/, '');
  if (!cur) return Buffer.from(t, 'utf8');
  const had = decode(cur);
  if (t === had) return cur;
  const crlfOnly = /\r\n/.test(had) && !/(^|[^\r])\n/.test(had);
  if (crlfOnly && !t.includes('\r')) t = t.replace(/\n/g, '\r\n');
  const eol = crlfOnly ? '\r\n' : '\n';
  if (/\n$/.test(had) && t && !/\n$/.test(t)) t += eol;
  return Buffer.concat([cur.subarray(0, 3).equals(BOM) ? BOM : Buffer.alloc(0), Buffer.from(t, 'utf8')]);
}

export function vaultStore(o: VaultOptions) {
  const root = fs.realpathSync(o.root);
  const win = process.platform === 'win32';
  const now = o.now ?? Date.now;
  const maxRead = (o.maxReadKb ?? 1024) * 1024;
  const cmp = (p: string) => (win ? p.toLowerCase() : p);
  const inside = (p: string) => cmp(p) === cmp(root) || cmp(p).startsWith(cmp(root) + path.sep);
  /** Свои записи: watcher не повторяет vault.changed для того же содержимого. */
  const own = new Map<string, string>();

  /** Путь → абсолютный, с проверками §1. Пусто — корень (только для list). */
  function resolve(input: string, allowRoot = false): { rel: string; abs: string; hit: ZoneHit } {
    if (allowRoot && (!input || input === '/' || input === '.')) return { rel: '', abs: root, hit: { zone: 'root', flags: [] } };
    const rel = normalizeVaultPath(input);
    if (rel instanceof Error) throw fail(rel.message, 400);
    let cur = root;
    for (const seg of rel.split('/')) {
      cur = path.join(cur, seg);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(cur);
      } catch {
        break; // дальше путь не существует
      }
      // на Windows lstat показывает junction как symlink
      if (st.isSymbolicLink()) throw fail('symlinks and junctions are not allowed inside the vault', 400);
    }
    let probe = path.join(root, ...rel.split('/'));
    while (probe !== root && !fs.existsSync(probe)) probe = path.dirname(probe);
    if (!inside(fs.realpathSync(probe))) throw fail('the path leaves the vault', 400);
    return { rel, abs: path.join(root, ...rel.split('/')), hit: o.zones.zoneOf(rel) };
  }
  const visible = (input: string, allowRoot = false) => {
    const r = resolve(input, allowRoot);
    if (r.hit.flags.includes('hidden')) throw fail('not found', 404);
    return r;
  };

  /** Создание: сегмент, отличающийся от существующего только регистром, — ошибка (на Windows это один файл). */
  function caseCollision(rel: string) {
    let dir = root;
    for (const seg of rel.split('/')) {
      let names: string[];
      try {
        names = fs.readdirSync(dir);
      } catch {
        return;
      }
      const same = names.find((n) => n.toLowerCase() === seg.toLowerCase());
      if (!same) return;
      if (same !== seg) throw fail(`"${same}" already exists with different letter case`, 409);
      dir = path.join(dir, same);
    }
    throw fail('a note with this name already exists', 409);
  }

  function atomic(abs: string, buf: Buffer) {
    const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.kityz-${randomBytes(4).toString('hex')}.tmp`);
    const fd = fs.openSync(tmp, 'wx');
    try {
      fs.writeSync(fd, buf);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      o.beforeRename?.();
      fs.renameSync(tmp, abs);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
  }

  /** FTS + имя/aliases + ссылки (5.4). Не-текстовые файлы — только имя (для `![[img.png]]`). */
  function index(rel: string, hit: ZoneHit, text: string | null, mtime: string) {
    if (hit.flags.includes('hidden')) return;
    o.db.vault.setNote(rel, text === null ? [] : aliasesOf(text), mtime);
    if (text === null || !INDEXED.test(rel)) return;
    o.db.vault.index(rel, titleOf(rel, text), body(text).slice(0, 200_000), zoneKey(hit));
    const lines = text.split(/\r?\n/);
    o.db.vault.setLinks(rel, parseLinks(text).map((l) => ({ ...l, context: (lines[l.line - 1] ?? '').trim() })));
  }
  const mtimeOf = (abs: string) => fs.statSync(abs, { throwIfNoEntry: false })?.mtime.toISOString() ?? new Date(now()).toISOString();

  function changed(op: string, rel: string, hit: ZoneHit, before: string | null, out: Buffer | null, who: string, jobId: string | null) {
    const hash = out ? sha256(out) : null;
    if (hash) (own.set(rel, hash), index(rel, hit, decode(out!), new Date(now()).toISOString()));
    o.db.vault.audit({ who, op, path: rel, zone: hit.zone, hashBefore: before, hashAfter: hash, jobId });
    o.broadcast('vault.changed', { path: rel, hash });
    o.onWrite?.(who);
    return { path: rel, hash: hash ?? '' };
  }

  /** readonly — отказ любой записи, включая систему (бриф, логи) и меня. */
  function writable() {
    if (o.mode?.() === 'readonly') throw fail('the vault is read-only (VAULT_MODE=readonly)', 403);
  }

  function textContent(content: string) {
    if (typeof content !== 'string') throw fail('content must be text', 400);
    if (content.includes('\u0000')) throw fail('only UTF-8 text can be written', 400);
    if (Buffer.byteLength(content, 'utf8') > MAX_WRITE) throw fail('the note is larger than 512 KB', 413);
  }

  const store = {
    root,
    resolve,
    list(dir: string): VaultEntry[] {
      const { rel, abs } = visible(dir, true);
      let ents: fs.Dirent[];
      try {
        ents = fs.readdirSync(abs, { withFileTypes: true });
      } catch {
        throw fail('folder not found', 404);
      }
      const out: VaultEntry[] = [];
      for (const e of ents) {
        if (e.isSymbolicLink() || TMP.test(e.name)) continue;
        const p = rel ? `${rel}/${e.name}` : e.name;
        const hit = o.zones.zoneOf(p);
        if (hit.flags.includes('hidden')) continue;
        const st = fs.statSync(path.join(abs, e.name));
        out.push({ name: e.name, path: p, type: e.isDirectory() ? 'dir' : 'file', size: st.size, mtime: st.mtime.toISOString(), zone: hit.zone });
      }
      return out.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
    },

    read(input: string): VaultFile {
      const { rel, abs, hit } = visible(input);
      let st: fs.Stats;
      try {
        st = fs.statSync(abs);
      } catch {
        throw fail('note not found', 404);
      }
      if (st.isDirectory()) throw fail('this is a folder', 400);
      const meta = { path: rel, zone: hit.zone, mtime: st.mtime.toISOString(), size: st.size };
      if (!TEXT.test(rel)) return { ...meta, binary: true, hash: sha256(fs.readFileSync(abs)), content: null, frontmatter: null };
      if (st.size > maxRead) throw fail(`the note is larger than ${maxRead / 1024} KB`, 413);
      const buf = fs.readFileSync(abs);
      const text = decode(buf);
      return { ...meta, binary: false, hash: sha256(buf), content: text, frontmatter: frontmatter(text) };
    },

    /** Байты файла (PDF, DOCX) для извлечения текста; те же проверки видимости, что у read. */
    bytes(input: string): Buffer {
      const { abs } = visible(input);
      const st = fs.statSync(abs, { throwIfNoEntry: false });
      if (!st?.isFile()) throw fail('note not found', 404);
      if (st.size > 20 * 1024 * 1024) throw fail('the file is larger than 20 MB', 413);
      return fs.readFileSync(abs);
    },

    create(input: string, content: string, who: string, jobId: string | null = null) {
      writable();
      const { rel, abs, hit } = visible(input);
      if (!TEXT.test(rel)) throw fail('only .md, .txt and .base notes can be created', 400);
      textContent(content);
      caseCollision(rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      const out = keepFormat(null, content);
      atomic(abs, out);
      return changed('create', rel, hit, null, out, who, jobId);
    },

    /** Новый файл с байтами (оригинал документа Legal, 5.6): без перезаписи, как create. */
    putFile(input: string, buf: Buffer, who: string, jobId: string | null = null) {
      writable();
      const { rel, abs, hit } = visible(input);
      if (buf.length > 25 * 1024 * 1024) throw fail('the file is larger than 25 MB', 413);
      caseCollision(rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      atomic(abs, buf);
      o.db.vault.setNote(rel, [], mtimeOf(abs));
      o.db.vault.audit({ who, op: 'create', path: rel, zone: hit.zone, hashBefore: null, hashAfter: sha256(buf), jobId });
      own.set(rel, sha256(buf));
      o.broadcast('vault.changed', { path: rel, hash: sha256(buf) });
      o.onWrite?.(who);
      return { path: rel, hash: sha256(buf) };
    },

    /** ifHash обязателен: не совпал — 409 с текущим содержимым. */
    write(input: string, content: string, ifHash: string | undefined, who: string, jobId: string | null = null) {
      writable();
      const { rel, abs, hit } = visible(input);
      if (!TEXT.test(rel)) throw fail('only .md, .txt and .base notes can be written', 400);
      textContent(content);
      let cur: Buffer;
      try {
        cur = fs.readFileSync(abs);
      } catch {
        throw fail('note not found — create it instead', 404);
      }
      const curHash = sha256(cur);
      if (!ifHash) throw fail('ifHash is required to overwrite a note (the hash from reading it)', 400);
      if (ifHash !== curHash) throw fail('the note changed since it was read', 409, { currentHash: curHash, currentContent: decode(cur) });
      const out = keepFormat(cur, content);
      if (out === cur) return { path: rel, hash: curHash };
      atomic(abs, out);
      return changed('write', rel, hit, curHash, out, who, jobId);
    },

    /** Дописать строку: старые байты не меняются, перевод строки — в стиле файла. */
    append(input: string, line: string, who: string, jobId: string | null = null) {
      writable();
      const { rel, abs, hit } = visible(input);
      if (/[\r\n]/.test(line)) throw fail('one line only', 400);
      let cur: Buffer | null = null;
      try {
        cur = fs.readFileSync(abs);
      } catch {}
      const had = cur ? decode(cur) : '';
      const eol = /\r\n/.test(had) ? '\r\n' : '\n';
      const add = `${had && !had.endsWith('\n') ? eol : ''}${line}${eol}`;
      const out = Buffer.concat([cur ?? Buffer.alloc(0), Buffer.from(add, 'utf8')]);
      if (out.length > MAX_WRITE * 4) throw fail('the log is too large', 413);
      if (!cur) fs.mkdirSync(path.dirname(abs), { recursive: true });
      atomic(abs, out);
      return changed('append', rel, hit, cur ? sha256(cur) : null, out, who, jobId);
    },

    move(fromIn: string, toIn: string, ifHash: string, who: string) {
      writable();
      const from = visible(fromIn);
      const to = visible(toIn);
      let cur: Buffer;
      try {
        cur = fs.readFileSync(from.abs);
      } catch {
        throw fail('note not found', 404);
      }
      if (sha256(cur) !== ifHash) throw fail('the note changed since it was read', 409, { currentHash: sha256(cur) });
      caseCollision(to.rel);
      fs.mkdirSync(path.dirname(to.abs), { recursive: true });
      fs.renameSync(from.abs, to.abs);
      o.db.vault.unindex(from.rel);
      index(to.rel, to.hit, TEXT.test(to.rel) ? decode(cur) : null, mtimeOf(to.abs));
      o.db.vault.audit({ who, op: 'move', path: `${from.rel} → ${to.rel}`, zone: to.hit.zone, hashBefore: ifHash, hashAfter: ifHash, jobId: null });
      own.set(to.rel, ifHash);
      o.broadcast('vault.changed', { path: from.rel, hash: null });
      o.broadcast('vault.changed', { path: to.rel, hash: ifHash });
      o.onWrite?.(who);
      return { path: to.rel, hash: ifHash };
    },

    /** В `.trash/` (как Obsidian), не удаление. */
    trash(input: string, ifHash: string, who: string) {
      writable();
      const { rel, abs, hit } = visible(input);
      let cur: Buffer;
      try {
        cur = fs.readFileSync(abs);
      } catch {
        throw fail('note not found', 404);
      }
      if (sha256(cur) !== ifHash) throw fail('the note changed since it was read', 409, { currentHash: sha256(cur) });
      const dir = path.join(root, '.trash');
      fs.mkdirSync(dir, { recursive: true });
      const ext = path.extname(abs);
      let dest = path.join(dir, path.basename(abs));
      for (let n = 1; fs.existsSync(dest); n++) dest = path.join(dir, `${path.basename(abs, ext)} ${n}${ext}`);
      fs.renameSync(abs, dest);
      o.db.vault.unindex(rel);
      o.db.vault.audit({ who, op: 'trash', path: rel, zone: hit.zone, hashBefore: ifHash, hashAfter: null, jobId: null });
      o.broadcast('vault.changed', { path: rel, hash: null });
      o.onWrite?.(who);
      return { path: rel, trashed: path.relative(root, dest).replace(/\\/g, '/') };
    },

    search: (q: string, zones: string[] | null, limit = 20) => o.db.vault.search(q, zones, limit),

    /** Байты (картинки, PDF) — только приложению по подписанной ссылке. */
    raw(input: string): { abs: string; size: number; rel: string } {
      const { rel, abs } = visible(input);
      const st = fs.statSync(abs, { throwIfNoEntry: false });
      if (!st?.isFile()) throw fail('file not found', 404);
      return { abs, size: st.size, rel };
    },

    /** Строка в `AI/Logs/Agent Log.md` — пишет система, не агент. */
    agentLog(what: string, details: string, src: string) {
      return store.append(AGENT_LOG, logLine(toLocal(now(), o.tz()), what, details, src), 'system');
    },

    /** Полная переиндексация (старт): всё, кроме hidden и symlink. */
    reindex(): number {
      o.db.vault.clearIndex();
      let n = 0;
      const walk = (dir: string, rel: string) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const p = rel ? `${rel}/${e.name}` : e.name;
          if (e.isSymbolicLink() || TMP.test(e.name) || o.zones.zoneOf(p).flags.includes('hidden')) continue;
          const abs = path.join(dir, e.name);
          if (e.isDirectory()) walk(abs, p);
          else {
            const st = fs.statSync(abs);
            const text = INDEXED.test(e.name) && st.size <= maxRead ? decode(fs.readFileSync(abs)) : null;
            index(p, o.zones.zoneOf(p), text, st.mtime.toISOString());
            if (text !== null) n++;
          }
        }
      };
      walk(root, '');
      return n;
    },

    /** Правки извне (Obsidian, obsidian-git, git-sync): debounce 500 мс → индекс и vault.changed; свои записи не дублируются. */
    watch(onError: (e: Error) => void = () => {}): () => void {
      const pending = new Set<string>();
      let timer: NodeJS.Timeout | undefined;
      const refresh = (raw: string) => {
        const rel = normalizeVaultPath(raw);
        if (rel instanceof Error || TMP.test(rel)) return;
        const hit = o.zones.zoneOf(rel);
        if (hit.flags.includes('hidden')) return;
        const abs = path.join(root, ...rel.split('/'));
        const st = fs.lstatSync(abs, { throwIfNoEntry: false });
        if (!st) {
          own.delete(rel);
          o.db.vault.unindex(rel);
          o.broadcast('vault.changed', { path: rel, hash: null });
          return;
        }
        if (st.isSymbolicLink() || !st.isFile()) return;
        if (!TEXT.test(rel) || st.size > maxRead) return void index(rel, hit, null, st.mtime.toISOString());
        const buf = fs.readFileSync(abs);
        const hash = sha256(buf);
        if (own.get(rel) === hash) return;
        own.delete(rel);
        index(rel, hit, decode(buf), st.mtime.toISOString());
        o.broadcast('vault.changed', { path: rel, hash });
      };
      const w = fs.watch(root, { recursive: true }, (_e, name) => {
        if (!name) return;
        pending.add(name.toString().replace(/\\/g, '/'));
        clearTimeout(timer);
        timer = setTimeout(() => {
          for (const p of [...pending]) {
            pending.delete(p);
            try {
              refresh(p);
            } catch (e) {
              onError(e as Error);
            }
          }
        }, 500);
      });
      w.on('error', onError);
      return () => (clearTimeout(timer), w.close());
    },
  };
  return store;
}
export type VaultStore = ReturnType<typeof vaultStore>;
