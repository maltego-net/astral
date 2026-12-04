// REST vault для приложения (5.1, токен приложения; скоуп island — без доступа). Байты картинок и PDF — подписанная ссылка.
import { createHmac, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Zones } from '@kityz/core';
import type { Db } from '../db.ts';
import type { VaultAgents } from './agent.ts';
import type { VaultGit } from './git.ts';
import type { NotesService } from './notes.ts';
import type { VaultStore } from './store.ts';

export interface VaultRoutesDeps {
  store: VaultStore | null;
  db: Db;
  zones: Zones;
  agents: VaultAgents;
  agentIds: string[];
  git: VaultGit | null;
  gitMode: 'off' | 'sync';
  warnings: string[];
  /** VAULT_MODE (5.8) — для /vault/config: веб выключает запись в readonly. */
  mode?: string;
  secret: string;
  notes: NotesService | null;
  now?: () => number;
}

const RAW_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf' };
const Path = z.string().min(1).max(240);
const Hash = z.string().regex(/^[a-f0-9]{64}$/);

export function vaultRoutes(app: FastifyInstance, d: VaultRoutesDeps) {
  const now = d.now ?? Date.now;
  const store = () => d.store ?? (() => { throw Object.assign(new Error('The vault is not connected yet: notes appear once VAULT_PATH points to your vault (on the server: setup.sh vault)'), { statusCode: 503 }); })();
  const sign = (p: string, exp: number) => createHmac('sha256', d.secret).update(`vault:${p}.${exp}`).digest('base64url');
  const rawUrl = (p: string) => {
    const exp = now() + 5 * 60_000;
    return `/vault/raw?path=${encodeURIComponent(p)}&exp=${exp}&sig=${sign(p, exp)}`;
  };
  /** 409 — с текущим содержимым, чтобы клиент мог слить правки. */
  const conflict = (e: unknown, reply: { code: (n: number) => { send: (b: unknown) => unknown } }) => {
    const x = e as Error & { statusCode?: number; currentHash?: string; currentContent?: string };
    if (x.statusCode !== 409) throw e;
    return reply.code(409).send({ error: x.message, ...(x.currentHash && { currentHash: x.currentHash }), ...(x.currentContent !== undefined && { currentContent: x.currentContent }) });
  };

  app.get('/vault/status', async () => ({
    connected: !!d.store,
    path: d.store?.root ?? null,
    git: d.gitMode,
    sync: d.git?.status() ?? null,
    events: d.db.vault.syncEntries(),
    indexSize: d.db.vault.indexSize(),
    zones: d.zones.names.filter((z) => z !== 'hidden'),
    matrix: d.agents.matrix(d.agentIds),
    warnings: d.warnings,
  }));
  app.get('/vault/tree', async (req) => store().list(z.object({ dir: z.string().max(240).default('') }).parse(req.query).dir));
  app.get('/vault/file', async (req) => {
    const f = store().read(z.object({ path: Path }).parse(req.query).path);
    return f.binary ? { ...f, rawUrl: rawUrl(f.path) } : f;
  });
  app.post('/vault/file', async (req, reply) => {
    const b = z.object({ path: Path, content: z.string() }).parse(req.body);
    return reply.code(201).send(store().create(b.path, b.content, 'me'));
  });
  app.put('/vault/file', async (req, reply) => {
    const b = z.object({ path: Path, content: z.string(), ifHash: Hash }).parse(req.body);
    try {
      return store().write(b.path, b.content, b.ifHash, 'me');
    } catch (e) {
      return conflict(e, reply);
    }
  });
  app.post('/vault/move', async (req, reply) => {
    const b = z.object({ from: Path, to: Path, ifHash: Hash }).parse(req.body);
    try {
      return store().move(b.from, b.to, b.ifHash, 'me');
    } catch (e) {
      return conflict(e, reply);
    }
  });
  app.post('/vault/trash', async (req, reply) => {
    const b = z.object({ path: Path, ifHash: Hash }).parse(req.body);
    try {
      return store().trash(b.path, b.ifHash, 'me');
    } catch (e) {
      return conflict(e, reply);
    }
  });
  app.get('/vault/search', async (req) => {
    const q = z.object({ q: z.string().min(1).max(200), zone: z.string().max(40).optional() }).parse(req.query);
    return store().search(q.q, q.zone ? [q.zone] : null, 50);
  });
  // картинки и PDF — по подписанной ссылке на 5 минут (для <img>), как /attachments/:id/content (4.6)
  app.get('/vault/raw', async (req, reply) => {
    const q = z.object({ path: Path, exp: z.coerce.number(), sig: z.string().max(100) }).parse(req.query);
    const good = Buffer.from(sign(q.path, q.exp));
    const got = Buffer.from(q.sig);
    if (!(q.exp > now()) || good.length !== got.length || !timingSafeEqual(good, got)) return reply.code(403).send({ error: 'the link expired' });
    const f = store().raw(q.path);
    const type = RAW_TYPES[path.extname(f.rel).toLowerCase()];
    return reply
      .header('content-type', type ?? 'application/octet-stream')
      .header('content-length', f.size)
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "sandbox; default-src 'none'")
      .header('content-disposition', `${type ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(path.basename(f.rel))}`)
      .send(fs.createReadStream(f.abs));
  });
  // ---- заметки (5.4) ----
  const notes = () => (store(), d.notes!);
  const Date_ = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
  app.get('/vault/config', async () => {
    const n = notes();
    return { ...n.config, values: n.values(), maxWriteKb: 512, mode: d.mode ?? 'normal' };
  });
  app.get('/vault/names', async () => notes().files());
  app.get('/vault/recent', async (req) => notes().recent(z.object({ limit: z.coerce.number().int().min(1).max(50).default(10) }).parse(req.query).limit));
  app.get('/vault/links', async (req) => notes().links(z.object({ path: Path }).parse(req.query).path));
  app.get('/vault/resolve', async (req) => {
    const q = z.object({ name: z.string().max(240), from: Path }).parse(req.query);
    return { path: notes().resolve(q.name, q.from) };
  });
  app.post('/vault/rename', async (req, reply) => {
    const b = z.object({ from: Path, to: Path, ifHash: Hash, updateLinks: z.boolean().default(true), dryRun: z.boolean().default(false) }).parse(req.body);
    try {
      if (!b.updateLinks) return store().move(b.from, b.to, b.ifHash, 'me');
      return b.dryRun ? notes().renamePreview(b.from, b.to) : notes().rename(b.from, b.to, b.ifHash);
    } catch (e) {
      return conflict(e, reply);
    }
  });
  app.post('/vault/relink', async (req) => {
    const b = z.object({ from: Path, to: Path, paths: z.array(Path).min(1).max(500) }).parse(req.body);
    return notes().relinkRetry(b.from, b.to, b.paths);
  });
  app.get('/vault/templates', async () => notes().templates());
  app.get('/vault/template', async (req) => {
    const q = z.object({ path: Path, title: z.string().max(200).default('') }).parse(req.query);
    return { text: notes().renderTemplate(q.path, q.title) };
  });
  app.post('/vault/new', async (req, reply) => {
    const b = z.object({ title: z.string().min(1).max(200), folder: z.string().max(240).optional(), template: Path.optional() }).parse(req.body);
    return reply.code(201).send(notes().newNote(b.title, b.folder, b.template));
  });
  app.post('/vault/from-template', async (req, reply) => {
    const b = z.object({ template: Path, path: Path.optional(), title: z.string().min(1).max(200) }).parse(req.body);
    const folder = b.path?.includes('/') ? b.path.slice(0, b.path.lastIndexOf('/')) : undefined;
    return reply.code(201).send(notes().newNote(b.title, folder, b.template));
  });
  app.post('/vault/daily', async (req) => notes().dailyNote(z.object({ date: Date_ }).parse(req.body).date));
  app.get('/vault/proposals', async (req) => d.db.vault.proposals(z.object({ status: z.enum(['pending', 'applied', 'rejected', 'stale']).optional() }).parse(req.query).status));
  app.get('/vault/audit', async (req) => {
    const q = z.object({ agent: z.string().max(40).optional(), limit: z.coerce.number().int().min(1).max(500).default(200) }).parse(req.query);
    return d.db.vault.auditList(q.agent ?? null, q.limit);
  });
}
