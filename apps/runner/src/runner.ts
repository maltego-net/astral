// Соединение раннера с оркестратором: hello, ping/pong, переподключение, приём команд.
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import {
  PROTOCOL_VERSION,
  RunnerCloseCode,
  parseOrchestratorMessage,
  type AttachmentMeta,
  type EngineId,
  type RunnerMessage,
} from '@kityz/core';
import os from 'node:os';
import path from 'node:path';
import { IntegrityError, download, localDeliverer, wslDeliverer } from './attach.ts';
import { fileURLToPath } from 'node:url';
import { branchStat, folderPush, folderStat, integrateBranch, pushBranch, reposIn, runJob } from './job.ts';
import { cleanup } from './cleanup.ts';
import { scanSkills } from './skills.ts';
import { runInWsl, type WslConfig } from './wsl.ts';
import { clearVoiceDir, modelName, transcribe, type VoiceConfig } from './voice.ts';

export interface RunnerConfig {
  /** `ws://127.0.0.1:7420/runner` */
  url: string;
  token: string;
  machineId: string;
  name: string;
  roots: string[];
  engines: EngineId[];
  worktreesDir: string;
  /** Сырые логи CLI по задачам. */
  runsDir: string;
  /** Временные папки scratch-запусков. */
  scratchDir: string;
  /** Потолок времени на один запуск движка (JOB_MAX_MINUTES). */
  jobTimeoutMs?: number;
  /** Сколько кадров копить, пока нет связи (по умолчанию 5000). */
  outboxMax?: number;
  /** Как запускать Team MCP; по умолчанию `node <@kityz/team-mcp/main>`. */
  teamMcp?: { command: string; args: string[] };
  /** Где работает модель: `local` — процесс раннера (без изоляции, тесты и dev); `wsl` — изолированный дистрибутив (шаг 3.5). */
  executor?: 'local' | 'wsl';
  /** Раннер работает под отдельной учёткой агентов: движкам можно её навыки и плагины. */
  extensions?: boolean;
  wsl?: WslConfig;
  /** Для тестов: подмена CLI движков. */
  engineBin?: Partial<Record<EngineId, { file: string; args: string[] }>>;
  /** Локальный исполнитель: куда класть вложения задач (по умолчанию ~/.kityz/attachments; в WSL — /var/lib/kityz/attachments). */
  attachmentsDir?: string;
  /** Только dev: эмуляция лимита после n событий-инструментов (KITYZ_SIMULATE_LIMIT_AFTER). */
  simulateLimitAfter?: number;
  /** Только dev: запуски на этих движках сразу отвечают limit без CLI (KITYZ_SIMULATE_LIMIT). */
  simulateLimit?: EngineId[];
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** Сколько ждать хоть какого-то кадра от оркестратора (он шлёт ping раз в 30 с), прежде чем считать связь мёртвой. */
  idleTimeoutMs?: number;
  log?: (level: 'info' | 'warn' | 'error', msg: string) => void;
  /** Голос (6.1): whisper.cpp на этой машине; нет — раннер не объявляет voice. */
  voice?: VoiceConfig | null;
}

export type StopResult = { reason: 'stopped' } | { reason: 'fatal'; message: string };

/** Пауза перед попыткой `attempt` (0, 1, 2…): base·2^attempt, не больше max, с разбросом ±25%, чтобы раннеры не стучались хором. */
export function backoffDelay(attempt: number, baseMs: number, maxMs: number, random = Math.random): number {
  const exp = Math.min(maxMs, baseMs * 2 ** attempt);
  return Math.round(exp * (0.75 + random() * 0.5));
}

const CLOSE_NAMES: Record<number, string> = Object.fromEntries(Object.entries(RunnerCloseCode).map(([k, v]) => [v, k]));

/**
 * Коды, после которых переподключаться бессмысленно: сам раннер настроен неверно
 * или на этой машине уже работает другой экземпляр. Остальные — временные.
 */
const FATAL_CLOSE: Partial<Record<number, string>> = {
  [RunnerCloseCode.machineMismatch]: 'MACHINE_ID does not match the machine of RUNNER_TOKEN',
  [RunnerCloseCode.replaced]: 'another runner with the same MACHINE_ID connected; this one stops',
};

const defaultLog: NonNullable<RunnerConfig['log']> = (level, msg) =>
  console[level === 'info' ? 'log' : level](`${new Date().toISOString()} [runner] ${msg}`);

/** HTTP-адрес оркестратора из адреса WebSocket раннера: ws://h:7420/runner → http://h:7420/. */
export function apiBaseFrom(wsUrl: string): string {
  const u = new URL(wsUrl);
  u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:';
  u.pathname = '/';
  u.search = '';
  return u.toString();
}

export function startRunner(cfg: RunnerConfig) {
  const log = cfg.log ?? defaultLog;
  const teamMcp = {
    ...(cfg.teamMcp ?? { command: process.execPath, args: [fileURLToPath(import.meta.resolve('@kityz/team-mcp/main'))] }),
    apiBase: apiBaseFrom(cfg.url),
  };
  const events = new EventEmitter<{ online: []; offline: [code: number] }>();
  const jobs = new Map<string, AbortController>();
  // вложения: раннер качает байты сам (токен раннера) и кладёт их вне рабочей копии, только на чтение
  const tmpDir = path.join(os.homedir(), '.kityz', 'tmp');
  const fetchTo = (a: AttachmentMeta, signal: AbortSignal) => download(teamMcp.apiBase, cfg.token, a, tmpDir, signal);
  const deliverer =
    cfg.executor === 'wsl' && cfg.wsl ? wslDeliverer(cfg.wsl, fetchTo, cfg.token) : localDeliverer(cfg.attachmentsDir ?? path.join(os.homedir(), '.kityz', 'attachments'), fetchTo);
  /** Идущие запуски → их вложения (guard импорта видит и доставленные посреди запуска). */
  const jobFiles = new Map<string, { taskId: string; list: AttachmentMeta[]; signal: AbortSignal }>();
  const deliverOne = async (jobId: string, taskId: string, a: AttachmentMeta, signal: AbortSignal) => {
    const where = await deliverer.deliver(taskId, a, signal);
    send({ type: 'attachment.delivered', id: a.id, jobId, path: where });
  };
  // Кадры на время обрыва. Переполнение: выбрасываем самые старые job.event, но не job.finished —
  // итог задачи важнее ленты. Кадры в полёте в момент обрыва теряются (дубли оркестратор отбросит по (jobId, seq)).
  const outboxMax = cfg.outboxMax ?? 5_000;
  const outbox: { type: RunnerMessage['type']; frame: string }[] = [];
  let dropped = 0;

  let ws: WebSocket;
  let ready = false; // welcome получен
  let attempt = 0;
  let stopped = false;
  let retryTimer: NodeJS.Timeout | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  let resolveStopped!: (r: StopResult) => void;
  const done = new Promise<StopResult>((r) => (resolveStopped = r));

  let landed: Promise<unknown> = Promise.resolve();
  const stop = (r: StopResult) => {
    if (stopped) return;
    stopped = true;
    if (r.reason === 'fatal') log('error', r.message);
    clearTimeout(retryTimer);
    clearTimeout(idleTimer);
    // задачи прерываются; оставшиеся running оркестратор закроет по activeJobs в следующем hello
    for (const c of jobs.values()) c.abort();
    ws.close(1000, 'runner stopping');
    resolveStopped(r);
  };

  const send = (m: RunnerMessage) => {
    const frame = JSON.stringify(m);
    if (ready && ws.readyState === WebSocket.OPEN) return ws.send(frame);
    outbox.push({ type: m.type, frame });
    if (outbox.length <= outboxMax) return;
    const oldest = outbox.findIndex((f) => f.type === 'job.event');
    if (oldest < 0) return; // одни job.finished — их не выбрасываем
    outbox.splice(oldest, 1);
    if (dropped++ === 0) log('warn', `offline outbox is full (${outboxMax}), dropping the oldest job events`);
  };

  const armIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      log('warn', 'orchestrator silent for too long, dropping the connection');
      ws.terminate();
    }, cfg.idleTimeoutMs ?? 75_000);
  };

  const onFrame = (raw: string) => {
    const r = parseOrchestratorMessage(raw);
    if (!r.ok) return log('warn', `invalid frame from orchestrator dropped: ${r.error}`);
    const m = r.value;
    switch (m.type) {
      case 'welcome':
        ready = true;
        attempt = 0;
        while (outbox.length && ws.readyState === WebSocket.OPEN) ws.send(outbox.shift()!.frame);
        if (dropped) log('warn', `${dropped} job events were dropped while offline`);
        dropped = 0;
        log('info', `online as ${cfg.machineId}`);
        events.emit('online');
        break;
      case 'ping':
        ws.send(JSON.stringify({ type: 'pong', nonce: m.nonce } satisfies RunnerMessage));
        break;
      case 'job.start': {
        if (jobs.has(m.jobId)) return log('warn', `job ${m.jobId} is already running, duplicate start ignored`);
        const ctl = new AbortController();
        jobs.set(m.jobId, ctl);
        log('info', `job ${m.jobId}: start in ${m.repoPath ?? 'scratch'} on ${m.engine}`);
        const jobCtx = {
          roots: cfg.roots,
          engines: cfg.engines,
          worktreesDir: cfg.worktreesDir,
          runsDir: cfg.runsDir,
          scratchDir: cfg.scratchDir,
          timeoutMs: cfg.jobTimeoutMs,
          teamMcp,
          engineBin: cfg.engineBin,
          simulateLimitAfter: cfg.simulateLimitAfter,
          simulateLimit: cfg.simulateLimit,
          extensions: cfg.extensions,
          bwrap: cfg.executor === 'local' && process.platform === 'linux',
          send,
          signal: ctl.signal,
        };
        const files = { taskId: m.taskId, list: [...(m.attachments ?? [])], signal: ctl.signal };
        jobFiles.set(m.jobId, files);
        void (async () => {
          // вложения — до старта движка: не доехали или не сошлись по sha256 → запуск не стартует
          // каталог есть всегда в WSL (для --add-dir и файлов посреди запуска); локально — только если есть файлы
          let attachmentsDir: string | undefined;
          try {
            if (files.list.length || cfg.executor === 'wsl') {
              await deliverer.ensureDir(m.taskId);
              attachmentsDir = deliverer.dirFor(m.taskId);
            }
            for (const a of files.list) await deliverOne(m.jobId, m.taskId, a, ctl.signal);
          } catch (e) {
            const error = e instanceof IntegrityError ? e.message : `attachment delivery failed: ${(e as Error).message}`;
            send({ type: 'job.event', jobId: m.jobId, seq: 0, at: new Date().toISOString(), event: { type: 'error', message: error } });
            return send({ type: 'job.finished', jobId: m.jobId, status: 'failed', error });
          }
          const ctx = { ...jobCtx, attachmentsDir };
          await (cfg.executor === 'wsl' && cfg.wsl ? runInWsl(m, { ...ctx, wsl: cfg.wsl, apiBase: teamMcp.apiBase, attachments: () => files.list }) : runJob(m, ctx));
        })().finally(() => {
          jobs.delete(m.jobId);
          jobFiles.delete(m.jobId);
          log('info', `job ${m.jobId}: finished`);
        });
        break;
      }
      case 'attachment.deliver': {
        // Send в задачу в работе: доставить сразу, агенту о нём скажет оркестратор
        const files = jobFiles.get(m.jobId);
        if (!files || files.taskId !== m.taskId) {
          send({ type: 'attachment.failed', id: m.attachment.id, jobId: m.jobId, error: 'the run is not active on this runner any more' });
          break;
        }
        files.list.push(m.attachment);
        void deliverOne(m.jobId, m.taskId, m.attachment, files.signal).catch((e: Error) => send({ type: 'attachment.failed', id: m.attachment.id, jobId: m.jobId, error: e.message.slice(0, 2_000) }));
        break;
      }
      case 'job.cancel':
        if (jobs.has(m.jobId)) jobs.get(m.jobId)!.abort();
        else log('warn', `cancel for unknown job ${m.jobId} ignored`);
        break;
      case 'branch.push':
        log('info', `job ${m.jobId}: push ${m.branch} from ${m.repoPath}`);
        void pushBranch(m, { roots: cfg.roots, signal: AbortSignal.timeout(180_000) }).then((r) => {
          if (r.type === 'branch.pushed' && !r.ok) log('warn', `job ${m.jobId}: push failed: ${r.error}`);
          send(r);
        });
        break;
      case 'branch.integrate':
        log('info', `job ${m.jobId}: land ${m.branch} on dev from ${m.repoPath}`);
        landed = integrateBranch(m, { roots: cfg.roots, scratchDir: cfg.scratchDir }).then((r) => {
          if (r.type === 'branch.integrated' && !r.ok) log('warn', `job ${m.jobId}: landing failed: ${r.error}`);
          send(r);
        });
        break;
      case 'skills.scan':
        // в WSL движки живут в домашней папке дистрибутива — её раннер пока не читает
        if (cfg.executor === 'wsl') send({ type: 'skills.list', requestId: m.requestId, ok: false, error: 'agents on this machine run in WSL: its skills are not scanned yet' });
        else void scanSkills().then((catalog) => send({ type: 'skills.list', requestId: m.requestId, ok: true, catalog }), (e: Error) => send({ type: 'skills.list', requestId: m.requestId, ok: false, error: e.message.slice(0, 4_000) }));
        break;
      case 'branch.stat':
        void branchStat(m, { roots: cfg.roots, signal: AbortSignal.timeout(30_000) }).then(send);
        break;
      case 'folder.stat':
        void folderStat(m, { roots: cfg.roots, signal: AbortSignal.timeout(30_000) }).then(send);
        break;
      case 'folder.push':
        log('info', `folder push ${m.branch} from ${m.repoPath}`);
        // клон до 5 минут + пуш до 2 минут
        void folderPush(m, { roots: cfg.roots, scratchDir: cfg.scratchDir, signal: AbortSignal.timeout(420_000) }).then((r) => {
          if (r.type === 'folder.pushed' && !r.ok) log('warn', `folder push failed: ${r.error}`);
          send(r);
        });
        break;
      case 'voice.transcribe':
        if (!cfg.voice) send({ type: 'voice.result', requestId: m.requestId, ok: false, error: 'voice is not set up on this machine' });
        else void transcribe(m, cfg.voice, { apiBase: teamMcp.apiBase, token: cfg.token }).then(send);
        break;
      case 'cleanup':
        log('info', `cleanup${m.dryRun ? ' (dry run)' : ''}: ${m.workspaces.length} workspaces, ${m.branches.length} branches`);
        void cleanup(m, { roots: cfg.roots, worktreesDir: cfg.worktreesDir, scratchDir: cfg.scratchDir, wsl: cfg.executor === 'wsl' ? cfg.wsl : undefined, removeAttachments: (t) => deliverer.remove(t) }).then(send);
        break;
    }
  };

  const connect = () => {
    ready = false;
    ws = new WebSocket(cfg.url, {
      headers: { Authorization: `Bearer ${cfg.token}` },
      handshakeTimeout: 10_000,
      maxPayload: 1024 * 1024,
    });

    ws.on('open', async () => {
      armIdle();
      // в hello — сами репозитории (корень-репо или репо на уровень ниже), чтобы их можно было выбрать в задаче
      const repos = cfg.executor === 'wsl' ? cfg.roots : await reposIn(cfg.roots);
      ws.send(
        JSON.stringify({
          type: 'hello',
          protocol: PROTOCOL_VERSION,
          machineId: cfg.machineId,
          name: cfg.name,
          platform: process.platform as 'win32' | 'linux' | 'darwin',
          roots: repos,
          engines: cfg.engines,
          // по этому списку оркестратор закроет running-запуски, которые раннер потерял при перезапуске
          // закончившиеся без связи тоже: их job.finished ещё в очереди, иначе оркестратор сочтёт их потерянными
          activeJobs: [...jobs.keys(), ...outbox.filter((f) => f.type === 'job.finished').map((f) => (JSON.parse(f.frame) as { jobId: string }).jobId)].slice(0, 100),
          ...(cfg.voice && { voice: { model: modelName(cfg.voice), languages: ['ru', 'de', 'en'] } }),
        } satisfies RunnerMessage),
      );
    });

    // Оркестратор отклонил рукопожатие. 401 — токен не тот, повторять бесполезно.
    ws.on('unexpected-response', (_req, res) => {
      if (res.statusCode === 401) stop({ reason: 'fatal', message: 'orchestrator rejected RUNNER_TOKEN (HTTP 401)' });
      else log('warn', `handshake rejected: HTTP ${res.statusCode}`);
      ws.terminate();
    });

    ws.on('message', (data) => {
      armIdle();
      onFrame(data.toString());
    });

    ws.on('close', (code, reason) => {
      ready = false;
      clearTimeout(idleTimer);
      events.emit('offline', code);
      if (stopped) return;
      const fatal = FATAL_CLOSE[code];
      if (fatal) return stop({ reason: 'fatal', message: fatal });
      const delay = backoffDelay(attempt++, cfg.backoffBaseMs ?? 1_000, cfg.backoffMaxMs ?? 60_000);
      log('warn', `disconnected (${code} ${CLOSE_NAMES[code] ?? ''} ${reason.toString()}), reconnecting in ${delay} ms`);
      retryTimer = setTimeout(connect, delay);
    });

    ws.on('error', (err) => log('warn', `connection error: ${err.message}`));
  };

  if (cfg.voice) clearVoiceDir(cfg.voice);
  connect();

  return Object.assign(events, {
    /** Остановить раннер и не переподключаться. */
    stop: () => {
      stop({ reason: 'stopped' });
      return landed.then(() => done);
    },
    /** Разрешается, когда раннер остановлен: вручную или из-за фатальной ошибки. */
    done,
  });
}

export type Runner = ReturnType<typeof startRunner>;
