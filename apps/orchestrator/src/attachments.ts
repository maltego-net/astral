// Вложения (шаг 4.6): приём потоком на диск, тип по содержимому, EXIF прочь, блобы контент-адресно в <dir>/<sha256> (0600),
// черновик до Send, привязка к задаче, отдача раннеру (только своей активной задаче) и мне (nosniff, sandbox, подписанное превью).
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ATTACH, IMAGE_KINDS, gitBlobHeader, preflight, sanitizeFilename, sniffType, stripImageMeta, uniqueName, type AttachmentMeta, type Task } from '@kityz/core';
import { bearer } from './auth.ts';
import type { Attachment, Db } from './db.ts';

export interface AttachmentDeps {
  db: Db;
  /** data/attachments: блобы и tmp/. */
  dir: string;
  /** Подпись ссылок превью (HMAC). */
  secret: string;
  isAgent: (id: string) => boolean;
  machineFor: (token: string | undefined) => string | null;
  broadcast: (type: 'attachment.updated', data: unknown) => void;
  /** Send: куда — чат агента, новая задача или задача в работе. Задача выбирается до привязки файлов, запуск — после. */
  /** chat — чат по теме (null — основной). */
  chatTask: (agent: string, chat?: string | null) => Task;
  newTask: (agent: string, text: string, names: string[]) => Task;
  activeTask: (agent: string) => Task | null;
  /** Куда на самом деле: документы Legal (5.6) — всегда новая задача разбора, даже из чата. */
  retarget?: (agent: string, files: Attachment[], target: 'chat' | 'task' | 'active') => 'chat' | 'task' | 'active';
  /** Файлы уже привязаны: сообщение в чат и запуск (чат, новая задача) или доставка в идущий запуск. */
  afterSend: (target: 'chat' | 'task' | 'active', task: Task, text: string, files: Attachment[]) => void;
  now?: () => number;
}

export const metaOf = (a: Attachment): AttachmentMeta => ({ id: a.id, name: a.name, sha256: a.sha256, gitBlob: a.gitBlob, size: a.size, mime: a.mime, commitAllowed: a.commitAllowed });
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const PREVIEW_MS = 5 * 60_000;

/** Поток → файл; больше cap — дальше читаем вхолостую (чтобы ответ 413 дошёл), память не растёт. */
function receive(src: Readable, file: string, cap: number): Promise<number | 'too_big'> {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(file, { mode: 0o600 });
    let size = 0;
    let over = false;
    out.on('error', (e) => !over && reject(e)); // после обрыва по лимиту ошибки записи уже не важны
    src.on('data', (c: Buffer) => {
      if (over) return;
      size += c.length;
      if (size > cap) {
        over = true;
        out.destroy();
        return resolve('too_big');
      }
      if (!out.write(c)) {
        src.pause();
        out.once('drain', () => src.resume());
      }
    });
    src.on('end', () => !over && out.end(() => resolve(size)));
    src.on('error', (e) => (out.destroy(), reject(e)));
  });
}

export function attachmentRoutes(app: FastifyInstance, d: AttachmentDeps) {
  const now = d.now ?? Date.now;
  const tmpDir = path.join(d.dir, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const blob = (sha: string) => path.join(d.dir, sha);
  const sign = (id: string, exp: number) => createHmac('sha256', d.secret).update(`${id}.${exp}`).digest('base64url');
  const view = (a: Attachment) => ({ ...a, ...(IMAGE_KINDS.some((k) => a.mime === `image/${k}`) && { previewUrl: previewUrl(a.id) }) });
  const previewUrl = (id: string) => {
    const exp = now() + PREVIEW_MS;
    return `/attachments/${id}/content?exp=${exp}&sig=${sign(id, exp)}`;
  };
  const changed = (a: Attachment | null) => a && d.broadcast('attachment.updated', view(a));

  // тело — поток: на диск, а не в память (D2)
  app.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload));

  app.post('/attachments', async (req, reply) => {
    const src = req.body as Readable;
    const fail = (code: number, error: string) => (src.resume(), reply.code(code).send({ error }));
    const agent = String(req.headers['x-agent'] ?? '');
    if (!d.isAgent(agent)) return fail(400, 'x-agent: unknown agent');
    let orig: string;
    try {
      orig = decodeURIComponent(String(req.headers['x-filename'] ?? '')).slice(0, 300);
    } catch {
      return fail(400, 'x-filename must be URI-encoded');
    }
    if (!orig) return fail(400, 'x-filename is required');
    const early = preflight(orig, Number(req.headers['content-length'] ?? 0));
    if (early) return fail(/over/.test(early) ? 413 : 415, early);
    if (d.db.attachments.uploadedSince(new Date(now() - HOUR).toISOString()) >= ATTACH.perHour) return fail(507, `Upload limit: ${ATTACH.perHour} files per hour`);
    if (d.db.attachments.totalBytes() >= ATTACH.totalBytes) return fail(507, 'Attachment storage is full (2 GB): close old tasks or wait for cleanup');

    const tmp = path.join(tmpDir, randomUUID());
    try {
      const size = await receive(src, tmp, ATTACH.streamCap);
      if (size === 'too_big') return reply.code(413).header('connection', 'close').send({ error: `${orig} is over ${ATTACH.streamCap / 1024 / 1024} MB` });
      if (!size) return reply.code(400).send({ error: 'the file is empty' });
      const r = await put(new Uint8Array(await fs.promises.readFile(tmp)), orig, agent, req.headers['x-keep-meta'] === '1');
      return 'error' in r ? reply.code(r.code).send({ error: r.error }) : reply.code(201).send(view(r));
    } finally {
      await fs.promises.rm(tmp, { force: true });
    }
  });

  /** Байты → черновик: тип по содержимому, EXIF прочь (если не просили сохранить), блоб контент-адресно. */
  async function put(raw: Uint8Array, orig: string, agent: string, keep = false): Promise<Attachment | { code: number; error: string }> {
    const t = sniffType(raw, orig);
    if (!t.ok) return { code: t.code, error: t.error };
    const body = IMAGE_KINDS.includes(t.kind) && !keep ? stripImageMeta(raw, t.kind) : raw;
    if (d.db.attachments.totalBytes() + body.length > ATTACH.totalBytes) return { code: 507, error: 'Attachment storage is full (2 GB)' };
    const sha256 = createHash('sha256').update(body).digest('hex');
    const gitBlob = createHash('sha1').update(gitBlobHeader(body.length)).update(body).digest('hex');
    // дубликат — тот же блоб; новый — пишется только один раз (wx)
    if (!fs.existsSync(blob(sha256))) await fs.promises.writeFile(blob(sha256), body, { mode: 0o600, flag: 'wx' }).catch((e: NodeJS.ErrnoException) => (e.code === 'EEXIST' ? undefined : Promise.reject(e)));
    const a = d.db.attachments.add({ sha256, gitBlob, size: body.length, mime: t.mime, name: sanitizeFilename(orig, t.ext), origName: orig, agentId: agent, metaStripped: body !== raw });
    changed(a);
    return a;
  }

  app.get('/attachments', async (req) => {
    const q = z.object({ agent: z.string().optional(), task: z.string().optional(), status: z.string().optional() }).parse(req.query);
    return d.db.attachments.list(q).map(view);
  });

  /** Привязать к задаче (то же делает Send) или сменить статус. */
  app.patch('/attachments/:id', async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const b = z.strictObject({ taskId: z.string().optional(), status: z.enum(['rejected', 'expired']).optional() }).parse(req.body);
    const a = d.db.attachments.get(id);
    if (!a) return reply.code(404).send({ error: 'attachment not found' });
    if (b.taskId) {
      if (a.status !== 'draft') return reply.code(409).send({ error: `already ${a.status}` });
      if (!d.db.tasks.get(b.taskId)) return reply.code(404).send({ error: 'task not found' });
      const taken = new Set(d.db.attachments.list({ task: b.taskId }).map((x) => x.name));
      changed(d.db.attachments.bind(id, b.taskId, uniqueName(a.name, taken)));
    }
    if (b.status) changed(d.db.attachments.setStatus(id, b.status));
    return view(d.db.attachments.get(id)!);
  });

  app.delete('/attachments/:id', async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const a = d.db.attachments.get(id);
    if (!a || !d.db.attachments.removeDraft(id)) return reply.code(409).send({ error: 'only a draft can be deleted' });
    if (!d.db.attachments.blobInUse(a.sha256)) await fs.promises.rm(blob(a.sha256), { force: true });
    d.broadcast('attachment.updated', { ...a, status: 'expired' });
    return { ok: true };
  });

  /** Composer → Send: ничего не запускается, пока я не нажал Send (D4). */
  app.post('/attachments/send', async (req, reply) => {
    const b = z
      .strictObject({ ids: z.array(z.string()).min(1).max(ATTACH.maxFiles), agent: z.string(), text: z.string().trim().max(4_000).default(''), target: z.enum(['chat', 'task', 'active']), chat: z.string().max(40).nullable().optional() })
      .parse(req.body);
    const files = b.ids.map((id) => d.db.attachments.get(id));
    if (files.some((a) => !a || a.status !== 'draft' || a.agentId !== b.agent)) return reply.code(409).send({ error: 'these files are not drafts for this agent any more' });
    const bindAll = (taskId: string) => {
      const taken = new Set(d.db.attachments.list({ task: taskId }).map((x) => x.name));
      return files.map((a) => {
        const name = uniqueName(a!.name, taken);
        taken.add(name);
        const r = d.db.attachments.bind(a!.id, taskId, name)!;
        changed(r);
        return r;
      });
    };
    const target = d.retarget?.(b.agent, files as Attachment[], b.target) ?? b.target;
    const task = target === 'active' ? d.activeTask(b.agent) : target === 'chat' ? d.chatTask(b.agent, b.chat) : d.newTask(b.agent, b.text, files.map((a) => a!.name));
    if (!task) return reply.code(409).send({ error: 'the agent has no task in progress' });
    // сначала привязка, потом запуск: запуск сразу берёт вложения задачи из БД
    const bound = bindAll(task.id);
    d.afterSend(target, task, b.text, bound);
    return { taskId: task.id, attachments: bound.map(view) };
  });

  /** Мне: картинка — inline (для <img> — подписанная ссылка на 5 минут), остальное — только скачать. */
  app.get('/attachments/:id/content', async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const q = req.query as { exp?: string; sig?: string };
    if (q.sig) {
      const exp = Number(q.exp);
      const good = Buffer.from(sign(id, exp));
      const got = Buffer.from(q.sig);
      if (!(exp > now()) || good.length !== got.length || !timingSafeEqual(good, got)) return reply.code(403).send({ error: 'the link expired' });
    }
    const a = d.db.attachments.get(id);
    if (!a || !fs.existsSync(blob(a.sha256))) return reply.code(404).send({ error: 'attachment not found' });
    const image = IMAGE_KINDS.some((k) => a.mime === `image/${k}`);
    return reply
      .header('content-type', a.mime)
      .header('content-length', a.size)
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "sandbox; default-src 'none'")
      .header('content-disposition', `${image ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(a.name)}`)
      .send(fs.createReadStream(blob(a.sha256)));
  });

  /** Раннеру: байты только вложения задачи, у которой идёт запуск на этом раннере. */
  app.get('/runner/attachments/:id', async (req, reply) => {
    const machine = d.machineFor(bearer(req.headers.authorization));
    if (!machine) return reply.code(401).send({ error: 'unauthorized' });
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const a = d.db.attachments.get(id);
    const live = a?.taskId && (a.status === 'ready' || a.status === 'delivered') && d.db.jobs.byTask(a.taskId).some((j) => j.status === 'running' && j.machineId === machine);
    if (!a || !live) return reply.code(403).send({ error: 'not an attachment of a job running on this runner' });
    return reply.header('content-type', 'application/octet-stream').header('content-length', a.size).header('x-sha256', a.sha256).send(fs.createReadStream(blob(a.sha256)));
  });

  // уборка: черновики через 7 дней, блобы — через 30 дней после закрытия последней задачи
  const sweep = () => {
    for (const a of d.db.attachments.expireDrafts(new Date(now() - ATTACH.draftDays * DAY).toISOString())) d.broadcast('attachment.updated', { ...a, status: 'expired' });
    for (const sha of d.db.attachments.releaseBlobs(new Date(now() - ATTACH.blobDays * DAY).toISOString())) fs.rmSync(blob(sha), { force: true });
  };
  sweep();
  const timer = setInterval(sweep, HOUR);
  timer.unref();
  app.addHook('onClose', async () => clearInterval(timer));

  return {
    put,
    blob,
    /** Привязать черновик к задаче (документ из vault для Legal). */
    bind(id: string, taskId: string): Attachment {
      const a = d.db.attachments.get(id)!;
      const taken = new Set(d.db.attachments.list({ task: taskId }).map((x) => x.name));
      const r = d.db.attachments.bind(id, taskId, uniqueName(a.name, taken))!;
      changed(r);
      return r;
    },
    /** Что получает запуск: у задачи — всё отправленное, у чата — только ещё не доставленное (старое уже лежит у агента). */
    forJob(task: Task): AttachmentMeta[] {
      const all = d.db.attachments.forTask(task.id);
      return (task.id.startsWith('chat-') ? all.filter((a) => a.status === 'ready') : all).map(metaOf);
    },
    delivered(id: string) {
      changed(d.db.attachments.delivered(id));
    },
    failed(id: string, error: string) {
      const a = d.db.attachments.get(id);
      if (a) d.broadcast('attachment.updated', { ...view(a), error });
    },
  };
}
