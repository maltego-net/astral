// Сессии чата и их группы: список, чтение, правка, удаление, поиск, сообщения, стоп, повтор и пуш папки.
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { EngineId, OrchestratorFolderPush, type RunnerMessage, type Task } from '@kityz/core';
import { ChatBody, ChatModel, IdParams, parse } from './app.ts';
import type { Db, Job, Session } from './db.ts';
import type { UiDelta } from './ui.ts';

export interface SessionDeps {
  db: Db;
  broadcast: (type: UiDelta, data: unknown) => void;
  /** Поставить запуск сессии в очередь. */
  enqueue: (task: Task) => { job: Job } | { code: number; error: string };
  /** Снять из очереди, отменить или закрыть запаркованный запуск задачи сессии вместе с его одобрениями. */
  stop: (taskId: string) => void;
  /** Привязать черновик файла к скрытой задаче сессии: запуск возьмёт его с собой. */
  bind: (id: string, taskId: string) => { name: string };
}

type FolderReply = Extract<RunnerMessage, { type: 'folder.stat' | 'folder.pushed' }>;

const deny = (statusCode: number, message: string): never => {
  throw Object.assign(new Error(message), { statusCode });
};

const GroupName = z.string().trim().min(1).max(80);
const GroupBody = z.strictObject({ name: GroupName });
const GroupPatch = z.strictObject({ name: GroupName.optional(), move: z.union([z.literal(-1), z.literal(1)]).optional() }).refine((b) => (b.name === undefined) !== (b.move === undefined), 'name or move');
const SearchQuery = z.strictObject({ q: z.string().trim().min(1).max(200) });
const PushCard = OrchestratorFolderPush.pick({ branch: true, sha: true, remote: true });
/** Окно текста вокруг совпадения для результатов поиска. */
const SNIPPET = 60;
/** Название сессии — первая строка первого сообщения. */
const TITLE_MAX = 60;
/** Ожидание ответа раннера: чуть дольше его собственных тайм-аутов на folder.stat и folder.push. */
const STAT_WAIT_MS = 35_000;
const PUSH_WAIT_MS = 430_000;

export function sessionRoutes(app: FastifyInstance, d: SessionDeps) {
  // модель сессии — те же поля и правила, что у ChatModel, но движок обязателен
  const m = ChatModel.shape;
  const SessionFields = z.strictObject({
    title: z.string().trim().min(1).max(200),
    groupId: z.string().nullable(),
    engine: EngineId,
    model: m.model.unwrap(),
    effort: m.effort.unwrap().unwrap(),
    mode: z.enum(['ask', 'edit', 'plan']),
    /** Папка на сервере; пустая строка — без папки. */
    repoPath: z.string().max(1_000),
  });
  const SessionPatch = SessionFields.partial();
  /** Файлы сообщения — черновики, загруженные из режима «Чат» (x-agent: session). */
  const Files = z.array(z.string()).max(10).default([]);
  const NewSession = SessionFields.omit({ title: true }).partial({ groupId: true, mode: true, repoPath: true }).extend({ text: ChatBody.shape.text, files: Files });
  const MessageBody = ChatBody.extend({ files: Files });
  /** Проверить всё до привязки, привязать; к тексту — строка с именами, чтобы и модель, и я видели, что было приложено. */
  const attach = (s: Session, text: string, ids: string[]) => {
    for (const id of ids) {
      const f = d.db.attachments.get(id);
      if (!f || f.status !== 'draft' || f.agentId !== 'session') deny(409, 'a file is no longer a draft of this chat; attach it again');
    }
    const names = ids.map((id) => d.bind(id, s.taskId).name);
    return names.length ? `${text}\n\nFiles: ${names.join(', ')}` : text;
  };

  const session = (id: string) => d.db.sessions.get(id) ?? deny(404, `no session ${id}`);
  /** Идущий запуск: последний запуск скрытой задачи сессии ещё не завершён. */
  const active = (taskId: string) => {
    const last = d.db.jobs.byTask(taskId).at(-1);
    return !!last && !['done', 'failed', 'cancelled', 'limit'].includes(last.status);
  };
  const groups = () => d.broadcast('groups.updated', d.db.sessionGroups.list());
  const checkGroup = (groupId: string | null | undefined) => {
    if (groupId && !d.db.sessionGroups.list().some((g) => g.id === groupId)) deny(400, `no group ${groupId}`);
  };
  /** Папка — только из корней подключённой серверной машины (linux), та же выборка, что у GET /machines. */
  const folder = (repoPath: string) => {
    const host = repoPath ? d.db.machines.list().find((x) => x.online && x.platform === 'linux' && x.roots.includes(repoPath)) : null;
    if (repoPath && !host) deny(400, `folder is not a root of a connected server machine: ${repoPath}`);
    return { repoPath, machineId: host?.id ?? null };
  };
  const run = (s: Session) => {
    const r = d.enqueue(d.db.tasks.get(s.taskId)!);
    return 'error' in r ? deny(r.code, r.error) : r.job;
  };
  /** Один ответ за раз (R24): планировщик ловит это только для папок. */
  const idle = (s: Session) => {
    if (active(s.taskId)) deny(409, 'the session has a running job; stop it first');
  };
  const stop = (s: Session) => {
    const job = d.db.jobs.byTask(s.taskId).at(-1);
    if (job?.status === 'running' && !app.runners.isOnline(job.machineId!)) deny(409, `machine ${job.machineId} is offline`);
    d.stop(s.taskId);
  };

  // ponytail: ожидания ответа раннера в памяти, как у diffstat; перезапуск оркестратора теряет запрос — кнопку нажмут ещё раз
  const waiters = new Map<string, { machine: string; resolve: (m: FolderReply | null) => void }>();
  async function ask(s: Session, frame: { type: 'folder.stat'; repoPath: string } | ({ type: 'folder.push'; repoPath: string } & z.infer<typeof PushCard>), ms: number): Promise<FolderReply> {
    const requestId = randomUUID();
    let timer: NodeJS.Timeout | undefined;
    const answer = new Promise<FolderReply | null>((resolve) => {
      waiters.set(requestId, { machine: s.machineId!, resolve });
      timer = setTimeout(() => resolve(null), ms);
    });
    try {
      if (!app.runners.send(s.machineId!, { ...frame, requestId })) return deny(409, `machine ${s.machineId} is offline`);
      const r = await answer;
      if (!r) return deny(504, 'the runner did not answer');
      return r.ok ? r : deny(409, r.error ?? 'failed');
    } finally {
      clearTimeout(timer);
      waiters.delete(requestId);
    }
  }
  const withFolder = (id: string) => {
    const s = session(id);
    return s.repoPath ? s : deny(409, 'the session has no folder');
  };

  app.get('/sessions', async () => ({ sessions: d.db.sessions.list(), groups: d.db.sessionGroups.list() }));

  app.post('/sessions', async (req, reply) => {
    const { text, repoPath, files, ...rest } = parse(NewSession, req.body);
    checkGroup(rest.groupId);
    const s = d.db.sessions.create({ ...rest, ...folder(repoPath ?? ''), title: text.split('\n')[0]!.trim().slice(0, TITLE_MAX) } as Parameters<Db['sessions']['create']>[0]);
    const message = d.db.sessions.addMessage(s.id, 'user', attach(s, text, files));
    const fresh = d.db.sessions.get(s.id)!;
    d.broadcast('session.updated', fresh);
    d.broadcast('session.message', message);
    return reply.code(201).send({ session: fresh, message, job: run(fresh) });
  });

  app.get('/sessions/search', async (req) => {
    const { q } = parse(SearchQuery, req.query);
    const needle = q.toLowerCase();
    return d.db.sessions.search(q).map((session) => {
      const text = d.db.sessions.messages(session.id).find((x) => x.text.toLowerCase().includes(needle))?.text;
      const i = text ? text.toLowerCase().indexOf(needle) : -1;
      return { session, snippet: text && i >= 0 ? text.slice(Math.max(0, i - SNIPPET), i + needle.length + SNIPPET) : null };
    });
  });

  app.get('/sessions/:id', async (req) => {
    const s = session(parse(IdParams, req.params).id);
    const job = d.db.jobs.byTask(s.taskId).at(-1);
    return {
      session: s,
      messages: d.db.sessions.messages(s.id),
      job: job ? { job, events: d.db.events.list(job.id) } : null,
      // у одобрений сессии task_id пуст (гранты только у задач агентов) — ищем по запуску
      approvals: job ? d.db.approvals.byJob(job.id).filter((a) => a.status === 'pending') : [],
    };
  });

  app.patch('/sessions/:id', async (req) => {
    const s = session(parse(IdParams, req.params).id);
    const { repoPath, ...rest } = parse(SessionPatch, req.body);
    const p = { ...rest } as Parameters<Db['sessions']['update']>[1];
    checkGroup(rest.groupId);
    if (repoPath !== undefined) {
      idle(s);
      Object.assign(p, folder(repoPath));
    }
    const out = d.db.sessions.update(s.id, p)!;
    d.broadcast('session.updated', out);
    return out;
  });

  // владелец уже подтвердил в интерфейсе (R28): идущий запуск останавливаем и удаляем
  app.delete('/sessions/:id', async (req) => {
    const s = session(parse(IdParams, req.params).id);
    if (active(s.taskId)) stop(s);
    d.db.sessions.remove(s.id);
    d.broadcast('session.deleted', { id: s.id });
    return { ok: true };
  });

  app.post('/sessions/:id/messages', async (req, reply) => {
    const s = session(parse(IdParams, req.params).id);
    idle(s);
    const b = parse(MessageBody, req.body);
    const message = d.db.sessions.addMessage(s.id, 'user', attach(s, b.text, b.files));
    d.broadcast('session.updated', d.db.sessions.get(s.id));
    d.broadcast('session.message', message);
    return reply.code(202).send({ message, job: run(s) });
  });

  app.post('/sessions/:id/stop', async (req, reply) => {
    const s = session(parse(IdParams, req.params).id);
    if (!active(s.taskId)) deny(409, 'the session has no running job');
    stop(s);
    return reply.code(202).send({ ok: true });
  });

  app.post('/sessions/:id/retry', async (req, reply) => {
    const s = session(parse(IdParams, req.params).id);
    idle(s);
    if (d.db.sessions.messages(s.id).at(-1)?.role !== 'user') deny(409, 'nothing to retry: the last message is not from the owner');
    return reply.code(202).send(run(s));
  });

  // карточка кнопки «Пуш»: что и куда уйдёт (R29), только чтение
  app.get('/sessions/:id/push/stat', async (req) => {
    const s = withFolder(parse(IdParams, req.params).id);
    const r = (await ask(s, { type: 'folder.stat', repoPath: s.repoPath }, STAT_WAIT_MS)) as Extract<FolderReply, { type: 'folder.stat' }>;
    return { branch: r.branch, sha: r.sha, remote: r.remote, commits: r.commits, stat: r.stat };
  });

  app.post('/sessions/:id/push', async (req) => {
    const s = withFolder(parse(IdParams, req.params).id);
    idle(s);
    await ask(s, { type: 'folder.push', repoPath: s.repoPath, ...parse(PushCard, req.body) }, PUSH_WAIT_MS);
    return { ok: true };
  });

  app.post('/groups', async (req, reply) => {
    const g = d.db.sessionGroups.create(parse(GroupBody, req.body).name);
    groups();
    return reply.code(201).send(g);
  });

  app.patch('/groups/:id', async (req) => {
    const { id } = parse(IdParams, req.params);
    const b = parse(GroupPatch, req.body);
    if (!d.db.sessionGroups.list().some((g) => g.id === id)) deny(404, `no group ${id}`);
    if (b.name !== undefined) d.db.sessionGroups.rename(id, b.name);
    else d.db.sessionGroups.move(id, b.move!);
    groups();
    return d.db.sessionGroups.list();
  });

  app.delete('/groups/:id', async (req) => {
    const { id } = parse(IdParams, req.params);
    const members = d.db.sessions.list().filter((s) => s.groupId === id);
    if (!d.db.sessionGroups.remove(id)) deny(404, `no group ${id}`);
    groups();
    for (const s of members) d.broadcast('session.updated', d.db.sessions.get(s.id));
    return { ok: true };
  });

  return {
    /** Ответ раннера на folder.stat / folder.push. */
    folderReply(machineId: string, m: FolderReply) {
      const w = waiters.get(m.requestId);
      if (w?.machine === machineId) w.resolve(m);
    },
  };
}
