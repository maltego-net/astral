// WebSocket /runner: раннеры сами подключаются сюда (раздел 3). Оркестратор движки не запускает.
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import { PROTOCOL_VERSION, RunnerCloseCode, parseRunnerMessage, type OrchestratorMessage, type RunnerMessage } from '@kityz/core';
import { bearer } from './auth.ts';
import type { Db } from './db.ts';

export interface RunnerOptions {
  db: Db;
  /** Токен → id машины; null, если токен чужой. */
  machineFor: (token: string | undefined) => string | null;
  helloTimeoutMs: number;
  /** Запуск завершён (после записи в БД): итог в чат агента, учёт лимитов. */
  onJobFinished?: (jobId: string) => void;
  /** Новое событие запуска записано. */
  onJobEvent?: (jobId: string, seq: number) => void;
  /** Раннер сообщил итог пуша ветки. */
  onBranchPushed?: (m: { jobId: string; ok: boolean; branch: string; error?: string | undefined }) => void;
  onBranchIntegrated?: (m: { jobId: string; ok: boolean; branch: string; skipped?: boolean | undefined; sha?: string | undefined; error?: string | undefined }) => void;
  /** Раннер прислал diff-статистику ветки. */
  onBranchStat?: (machineId: string, m: { requestId: string; ok: boolean; stat?: string | undefined; error?: string | undefined }) => void;
  /** Раннер ответил на folder.stat или folder.push (кнопка «Пуш» сессии). */
  onFolder?: (machineId: string, m: Extract<RunnerMessage, { type: 'folder.stat' | 'folder.pushed' }>) => void;
  /** Запуски, потерянные раннером (failOrphans после hello). */
  onOrphans?: (jobIds: string[]) => void;
  /** Ответ на skills.scan: библиотека навыков машины. */
  onSkills?: (machineId: string, m: Extract<RunnerMessage, { type: 'skills.list' }>) => void;
  onCleanupDone?: (m: Extract<RunnerMessage, { type: 'cleanup.done' }>) => void;
  /** Вложение доставлено исполнителю или не доставлено (4.6). */
  onAttachment?: (m: Extract<RunnerMessage, { type: 'attachment.delivered' | 'attachment.failed' }>) => void;
  /** Машина стала online/offline. */
  onMachine?: (machineId: string) => void;
  /** Раннер распознал запись (6.1). */
  onVoiceResult?: (machineId: string, m: Extract<RunnerMessage, { type: 'voice.result' }>) => void;
  pingIntervalMs: number;
}

/** Невалидных кадров подряд, после которых рвём соединение. */
const MAX_INVALID_IN_A_ROW = 10;

/** Отправка команд подключённым раннерам. */
export interface RunnerHub {
  /** Машина прошла hello и сейчас на связи. */
  isOnline(machineId: string): boolean;
  /** `false`, если машины нет на связи. */
  send(machineId: string, m: OrchestratorMessage): boolean;
  /** Машины на связи, где установлен whisper (6.1): ПК (win32) — первым, сервер — запасной. */
  voice(): { machineId: string; model: string; platform: string }[];
}

declare module 'fastify' {
  interface FastifyInstance {
    runners: RunnerHub;
  }
}

export function runnerRoutes(app: FastifyInstance, o: RunnerOptions): RunnerHub {
  /** Текущее соединение каждой машины. Новое подключение той же машины вытесняет старое. */
  const current = new Map<string, WebSocket>();
  const voiceCaps = new Map<string, { model: string; platform: string }>();

  app.get(
    '/runner',
    {
      websocket: true,
      // Чужой токен отсекаем ещё на рукопожатии: HTTP 401, WebSocket не открывается.
      preValidation: async (req, reply) => {
        if (!o.machineFor(bearer(req.headers.authorization))) return reply.code(401).send({ error: 'unauthorized' });
      },
    },
    (socket, req) => {
      const tokenMachine = o.machineFor(bearer(req.headers.authorization))!;
      const log = req.log.child({ machine: tokenMachine });
      let machineId: string | null = null; // появляется после валидного hello
      let invalid = 0;
      let awaitingPong: string | null = null;
      let pingTimer: NodeJS.Timeout | undefined;

      const send = (m: OrchestratorMessage) => socket.send(JSON.stringify(m));

      /** Снять машину с учёта, если это соединение всё ещё её текущее. */
      const release = () => {
        if (machineId && current.get(machineId) === socket) {
          current.delete(machineId);
          voiceCaps.delete(machineId);
          o.db.machines.offline(machineId);
          o.onMachine?.(machineId);
          log.info('runner offline');
        }
      };

      const close = (code: number, reason: string) => {
        log.warn({ code }, `closing runner connection: ${reason}`);
        release();
        socket.close(code, reason);
      };

      const helloTimer = setTimeout(() => close(RunnerCloseCode.helloTimeout, 'no hello in time'), o.helloTimeoutMs);

      const ping = () => {
        if (awaitingPong) return close(RunnerCloseCode.pingTimeout, 'no pong');
        awaitingPong = randomUUID();
        send({ type: 'ping', nonce: awaitingPong });
      };

      /** Запуск существует и принадлежит этой машине — иначе раннер пишет не в своё. */
      const ownJob = (jobId: string) => {
        const job = o.db.jobs.get(jobId);
        if (job?.machineId === machineId) return true;
        log.warn({ jobId }, job ? 'job belongs to another machine, dropped' : 'unknown job, dropped');
        return false;
      };

      /** Запуск сессии закрыт как прерванный при старте оркестратора (AE9), а раннер о нём ещё знает. */
      const interrupted = (jobId: string) => {
        const job = o.db.jobs.get(jobId);
        return job?.status === 'failed' && job.machineId === machineId && !!o.db.sessions.ofTask(job.taskId);
      };

      socket.on('message', (data, isBinary) => {
        try {
          const r = isBinary ? ({ ok: false, error: 'binary frame' } as const) : parseRunnerMessage(data.toString());

          if (!machineId) {
            if (!r.ok || r.value.type !== 'hello') return close(RunnerCloseCode.protocolError, 'first frame must be hello');
            if (r.value.machineId !== tokenMachine) return close(RunnerCloseCode.machineMismatch, 'machineId does not match token');
            clearTimeout(helloTimer);
            machineId = tokenMachine;
            const old = current.get(machineId);
            current.set(machineId, socket);
            old?.close(RunnerCloseCode.replaced, 'replaced by a new connection');
            o.db.machines.online(r.value);
            if (r.value.voice) voiceCaps.set(machineId, { model: r.value.voice.model, platform: r.value.platform });
            else voiceCaps.delete(machineId);
            const orphans = o.db.jobs.failOrphans(machineId, r.value.activeJobs ?? []);
            if (orphans.length) log.warn({ orphans }, 'running jobs lost by the runner marked failed');
            o.onOrphans?.(orphans);
            send({ type: 'welcome', protocol: PROTOCOL_VERSION });
            for (const id of r.value.activeJobs ?? []) if (interrupted(id)) send({ type: 'job.cancel', jobId: id });
            pingTimer = setInterval(ping, o.pingIntervalMs);
            log.info('runner online');
            // после сверки и welcome: планировщик может сразу отправить job.start
            o.onMachine?.(machineId);
            return;
          }

          if (!r.ok) {
            log.warn({ error: r.error }, 'invalid frame dropped');
            if (++invalid > MAX_INVALID_IN_A_ROW) close(RunnerCloseCode.protocolError, 'too many invalid frames');
            return;
          }
          invalid = 0;
          o.db.machines.seen(machineId);

          const m = r.value;
          switch (m.type) {
            case 'hello':
              log.warn('repeated hello ignored');
              break;
            case 'pong':
              if (m.nonce === awaitingPong) awaitingPong = null;
              break;
            case 'job.event':
              if (ownJob(m.jobId) && o.db.events.add(m.jobId, m.seq, m.at, m.event)) o.onJobEvent?.(m.jobId, m.seq);
              break;
            case 'job.finished':
              // итог нашего job.cancel не превращает «прерван» в «остановлен»; запуск, который сервер уже остановил сам
              // (стоп без подтверждения раннера), не перезаписывается поздним ответом
              if (ownJob(m.jobId) && !(m.status === 'cancelled' && interrupted(m.jobId)) && o.db.jobs.get(m.jobId)?.status !== 'cancelled') {
                o.db.jobs.finish(m);
                o.onJobFinished?.(m.jobId);
              }
              break;
            case 'branch.pushed':
              if (ownJob(m.jobId)) o.onBranchPushed?.(m);
              break;
            case 'branch.integrated':
              if (ownJob(m.jobId)) o.onBranchIntegrated?.(m);
              break;
            case 'cleanup.done':
              o.onCleanupDone?.(m);
              break;
            case 'branch.stat':
              o.onBranchStat?.(machineId, m);
              break;
            case 'folder.stat':
            case 'folder.pushed':
              o.onFolder?.(machineId, m);
              break;
            case 'skills.list':
              o.onSkills?.(machineId, m);
              break;
            case 'attachment.delivered':
            case 'attachment.failed':
              if (ownJob(m.jobId)) o.onAttachment?.(m);
              break;
            case 'voice.result':
              o.onVoiceResult?.(machineId, m);
              break;
          }
        } catch (e) {
          // Ошибка БД или баг обработчика не должны ронять процесс; кадр теряется, соединение живёт.
          log.error({ err: e }, 'failed to handle runner frame');
        }
      });

      socket.on('close', () => {
        clearTimeout(helloTimer);
        clearInterval(pingTimer);
        release();
      });
      socket.on('error', (err) => log.warn({ err }, 'runner socket error'));
    },
  );

  return {
    isOnline: (machineId) => current.has(machineId),
    voice: () => [...voiceCaps].filter(([id]) => current.has(id)).map(([machineId, c]) => ({ machineId, ...c })).sort((a, b) => Number(b.platform === 'win32') - Number(a.platform === 'win32')),
    send(machineId, m) {
      const socket = current.get(machineId);
      if (!socket || socket.readyState !== socket.OPEN) return false; // нет соединения — «не отправлено», а не исключение
      socket!.send(JSON.stringify(m));
      return true;
    },
  };
}
