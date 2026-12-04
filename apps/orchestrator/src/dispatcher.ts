// Очередь и планировщик (раздел 5.3): кто, на каком движке, на какой машине и когда работает.
// Запуск ждёт в jobs со статусом queued; движок и машину выбираем в момент старта, слоты — на всю систему.
import { z } from 'zod';
import { ENGINE_IDS, EngineId, type AgentId, type Task } from '@kityz/core';
import type { Db, EngineState, Job, Lane, Machine, Session, WaitCode } from './db.ts';
import type { Agents } from './personas.ts';
import type { PushMessage } from './push.ts';
import type { UiDelta } from './ui.ts';

/** `{"claude":{"main":1,"fast":1},"codex":{...}}` — сколько запусков движка одновременно на всю систему. `session` необязателен: без него SESSION_SLOTS. */
export const EngineSlots = z.partialRecord(EngineId, z.strictObject({ main: z.number().int().min(0).max(10), fast: z.number().int().min(0).max(10), session: z.number().int().min(0).max(10).optional() }));
export type EngineSlots = z.infer<typeof EngineSlots>;
export const DEFAULT_SLOTS: EngineSlots = { claude: { main: 1, fast: 1 }, codex: { main: 1, fast: 1 } };
const SESSION_SLOTS = 2;

export interface EngineView extends EngineState {
  slots: Record<Lane, { used: number; total: number }>;
}
export interface QueueItem {
  job: Job;
  task: { id: string; title: string; priority: string };
  agent: string;
  /** 1 — следующий на старт. */
  position: number;
}

export interface SchedulerDeps {
  db: Db;
  agents: Agents;
  isOnline: (machineId: string) => boolean;
  /** Отправить job.start; false — машина отвалилась, запуск вернётся в очередь. */
  launch: (job: Job, task: Task, engine: EngineId, machine: Machine) => boolean;
  notify: (m: PushMessage) => void;
  broadcast: (type: UiDelta, data: unknown) => void;
  /** Причина ожидания запуска изменилась (task.blockedReason, карточка агента). */
  onWait: (job: Job) => void;
  slots?: EngineSlots | undefined;
  /** Запусков в полосе main на агента в сутки (по умолчанию 30). */
  dailyCap?: number | undefined;
  /** Лимит без известного времени сброса: сколько не трогать движок (по умолчанию 60 мин). */
  cooldownMs?: number | undefined;
  /** Сколько раз задача может сменить движок по лимиту (по умолчанию 4). */
  maxSwitches?: number | undefined;
  /** Часовой пояс владельца: полночь для дневного лимита, время в текстах. */
  tz?: string | undefined;
}

const ENGINE_NAME: Record<string, string> = { claude: 'Claude', codex: 'Codex' };
const engineName = (e: string) => ENGINE_NAME[e] ?? e;

/** Начало текущих суток в часовом поясе `tz`. ponytail: в день перевода часов полночь может съехать на час. */
export function dayStart(tz: string, at = Date.now()): number {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(at)
      .map((x) => [x.type, x.value]),
  );
  const since = (Number(p.hour) % 24) * 3_600_000 + Number(p.minute) * 60_000 + Number(p.second) * 1_000;
  return at - since - (at % 1_000);
}

export function createScheduler(d: SchedulerDeps) {
  const slots = d.slots ?? DEFAULT_SLOTS;
  const cap = d.dailyCap ?? 30;
  const cooldown = d.cooldownMs ?? 60 * 60_000;
  const maxSwitches = d.maxSwitches ?? 4;
  const tz = d.tz ?? 'Europe/Berlin';
  const hhmm = (iso: string) => new Intl.DateTimeFormat('ru-RU', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
  /** Мест полосы у движка; движка нет в ENGINE_SLOTS — 0. */
  const total = (e: EngineId, lane: Lane) => {
    const s = slots[e];
    return s ? (s[lane] ?? SESSION_SLOTS) : 0;
  };
  const folderKey = (s: Session) => `${s.machineId}|${s.repoPath}`;

  // ponytail: флаги «уже предупредили» в памяти — после перезапуска оркестратора пуш может прийти ещё раз
  let bothWarned = false;
  const capWarned = new Set<string>(); // «агент|начало суток»
  const switchWarned = new Set<string>(); // задачи

  // ---- состояние движков ----

  function engineState(e: EngineId): EngineState {
    return d.db.engines.list().find((s) => s.engine === e) ?? { engine: e, state: 'ok', resetAt: null, reason: null, source: 'detector', updatedAt: null };
  }
  /** Наступил reset_at → ok. true — что-то изменилось. */
  function refreshEngines(): boolean {
    let changed = false;
    for (const s of d.db.engines.list()) {
      if (s.state !== 'ok' && s.resetAt && Date.parse(s.resetAt) <= Date.now()) {
        d.db.engines.set({ engine: s.engine, state: 'ok', resetAt: null, reason: null, source: 'detector' });
        changed = true;
      }
    }
    if (changed) enginesChanged();
    return changed;
  }
  function slotUse(): Map<string, number> {
    const used = new Map<string, number>();
    for (const j of d.db.jobs.running()) if (j.engine) used.set(`${j.engine}:${j.lane}`, (used.get(`${j.engine}:${j.lane}`) ?? 0) + 1);
    return used;
  }
  function engines(): EngineView[] {
    const used = slotUse();
    return ENGINE_IDS.map((e) => ({
      ...engineState(e),
      slots: {
        main: { used: used.get(`${e}:main`) ?? 0, total: total(e, 'main') },
        fast: { used: used.get(`${e}:fast`) ?? 0, total: total(e, 'fast') },
        session: { used: used.get(`${e}:session`) ?? 0, total: total(e, 'session') },
      },
    }));
  }
  const enginesChanged = () => d.broadcast('engine.updated', engines());
  /** Оба движка на лимите — один пуш, пока состояние не изменится. После прохода: продолжение уже в очереди. */
  function checkBoth() {
    const all = ENGINE_IDS.map(engineState);
    if (!all.every((s) => s.state === 'exhausted')) {
      bothWarned = false;
      return;
    }
    if (bothWarned) return;
    bothWarned = true;
    const until = all.map((s) => `${engineName(s.engine)} until ${s.resetAt ? hhmm(s.resetAt) : '?'}`).join(', ');
    d.notify({ title: 'Both engines hit their limits', body: `${until}. Tasks in the queue: ${d.db.jobs.queued().length}`, url: '/#/limits', tag: 'engines-exhausted' });
  }
  function setEngine(e: EngineId, state: EngineState['state'], o: { resetAt?: string | null; reason?: string | null; source?: EngineState['source'] } = {}) {
    d.db.engines.set({ engine: e, state, resetAt: o.resetAt ?? null, reason: o.reason ?? null, source: o.source ?? 'detector' });
    enginesChanged();
  }

  // ---- очередь ----

  function queue(): QueueItem[] {
    return d.db.jobs.queued().map((job, i) => {
      const t = d.db.tasks.get(job.taskId);
      return { job, task: { id: job.taskId, title: d.db.sessions.ofTask(job.taskId)?.title ?? t?.title ?? job.taskId, priority: t?.priority ?? 'normal' }, agent: t?.assignee ?? '?', position: i + 1 };
    });
  }
  const queueChanged = () => d.broadcast('queue.updated', queue());
  const paused = () => d.db.settings.get('paused') === '1';

  /** Порядок движков: ручной → (начатая задача) текущий → preferred → fallback. */
  function engineOrder(job: Job, task: Task, prev: Job | null): EngineId[] {
    const manual = job.wantEngine ?? task.engine;
    if (manual) return [manual];
    const p = d.agents.get(task.assignee as AgentId)!.persona;
    const current = task.target ? (task.currentEngine ?? prev?.engine ?? null) : (prev?.engine ?? null);
    return [...new Set([current, p.engines.preferred, p.engines.fallback].filter((e): e is EngineId => !!e))];
  }

  let busy = false;
  let again = false;
  /** Один проход по очереди: стартует всё, что может стартовать, остальным пишет причину ожидания. */
  function schedule() {
    if (busy) {
      again = true; // вызов изнутри прохода (launch → события) — повторим после
      return;
    }
    busy = true;
    try {
      do {
        again = false;
        pass();
      } while (again);
    } finally {
      busy = false;
    }
  }

  function pass() {
    refreshEngines();
    const jobs = d.db.jobs.queued();
    let changed = false;
    const wait = (job: Job, code: WaitCode, text: string) => {
      if (d.db.jobs.setWait(job.id, code, text)) {
        changed = true;
        d.onWait(d.db.jobs.get(job.id)!);
      }
    };
    if (paused()) {
      for (const job of jobs) wait(job, 'paused', 'paused');
      if (changed) queueChanged();
      checkBoth();
      return;
    }
    const used = slotUse();
    const online = d.db.machines.list().filter((m) => d.isOnline(m.id));
    // папки с идущим запуском сессии: в одной папке работает одна сессия
    const folders = new Set(d.db.jobs.running().flatMap((j) => {
      const s = d.db.sessions.ofTask(j.taskId);
      return s?.repoPath ? [folderKey(s)] : [];
    }));
    let started = false;
    for (const job of jobs) {
      const task = d.db.tasks.get(job.taskId);
      // сессия идёт без персоны (исполнитель me); удалённая сессия отменяется как запуск без персоны
      const session = d.db.sessions.ofTask(job.taskId);
      if (!task || (!session && !d.agents.has(task.assignee as AgentId))) {
        d.db.jobs.cancelQueued(job.id); // задачу переназначили на меня или персону убрали
        changed = true;
        continue;
      }
      const agent = session ? null : d.agents.get(task.assignee as AgentId)!.persona;
      if (agent && job.lane === 'main') {
        const since = dayStart(tz);
        if (d.db.jobs.startedSince(agent.id, new Date(since).toISOString()) >= cap) {
          wait(job, 'daily_cap', `daily limit of ${cap} runs, until midnight`);
          const k = `${agent.id}|${since}`;
          if (!capWarned.has(k)) {
            capWarned.add(k);
            d.notify({ title: `${agent.name}: daily run limit`, body: `${cap} runs today. The rest waits until midnight.`, url: '/#/limits', tag: `cap-${agent.id}` });
          }
          continue;
        }
      }
      const prev = job.prevJobId ? d.db.jobs.get(job.prevJobId) : null;
      // задача с репо — только на своей машине (там её worktree); scratch — любая, сначала прошлая (resume), потом server
      // сессия — только на серверном раннере (linux), с папкой — на машине этой папки
      const pinned = session ? session.machineId : task.target?.machineId;
      const pool = session ? online.filter((m) => m.platform === 'linux') : online;
      const cands = pinned
        ? pool.filter((m) => m.id === pinned)
        : [...pool].sort((a, b) => Number(b.id === prev?.machineId) - Number(a.id === prev?.machineId) || Number(b.id === 'server') - Number(a.id === 'server'));
      if (!cands.length) {
        wait(job, 'machine_offline', pinned ? `machine ${pinned} is offline` : session ? 'no server runner is online' : 'no machine is online');
        continue;
      }
      if (session?.repoPath && folders.has(folderKey(session))) {
        wait(job, 'folder_busy', `another session is working in ${session.repoPath}`);
        continue;
      }
      let pick: { engine: EngineId; machine: Machine } | null = null;
      const seen = { busy: [] as EngineId[], exhausted: [] as EngineState[], switches: false, missing: [] as EngineId[] };
      for (const e of session ? [session.engine as EngineId] : engineOrder(job, task, prev)) {
        if (prev && task.target && e !== prev.engine && task.engineSwitches >= maxSwitches) {
          seen.switches = true;
          continue;
        }
        const st = engineState(e);
        if (st.state === 'exhausted') {
          seen.exhausted.push(st);
          continue;
        }
        const m = cands.find((x) => x.engines.includes(e));
        if (!m) {
          seen.missing.push(e);
          continue;
        }
        if ((used.get(`${e}:${job.lane}`) ?? 0) >= total(e, job.lane)) {
          seen.busy.push(e);
          continue;
        }
        pick = { engine: e, machine: m };
        break;
      }
      if (!pick) {
        if (seen.busy.length) wait(job, 'engine_busy', `waiting for ${seen.busy.map(engineName).join(' / ')}: slot busy`);
        else if (seen.exhausted.length || seen.switches) {
          const until = seen.exhausted.map((s) => `${engineName(s.engine)} until ${s.resetAt ? hhmm(s.resetAt) : '?'}`).join(', ');
          wait(job, 'engine_exhausted', `${until ? `asleep: ${until}` : 'waiting for the limit to reset'}${seen.switches ? ` (already ${maxSwitches} engine switches)` : ''}`);
          if (seen.switches && !switchWarned.has(task.id)) {
            switchWarned.add(task.id);
            d.notify({ title: `${agent!.name}: no engine switches left`, body: `${task.title}: ${maxSwitches} engine switches, waiting for the limit to reset`, url: '/#/limits', tag: `switches-${task.id}` });
          }
        } else wait(job, 'machine_offline', `no machine with ${seen.missing.map(engineName).join(' / ')}`);
        continue;
      }
      if (!d.db.jobs.start(job.id, pick.engine, pick.machine.id)) continue;
      const key = `${pick.engine}:${job.lane}`;
      used.set(key, (used.get(key) ?? 0) + 1);
      if (session?.repoPath) folders.add(folderKey(session));
      changed = started = true;
      if (!d.launch(d.db.jobs.get(job.id)!, task, pick.engine, pick.machine)) {
        d.db.jobs.requeue(job.id);
        used.set(key, used.get(key)! - 1);
        if (session?.repoPath) folders.delete(folderKey(session));
        wait(job, 'machine_offline', `machine ${pick.machine.id} dropped while starting`);
      }
    }
    if (changed) queueChanged();
    if (started) d.broadcast('engine.updated', engines());
    checkBoth();
  }

  return {
    schedule,
    queue,
    engines,
    engineState,
    paused,
    queueChanged,
    /** Лимит движка: exhausted до resetAt (или на cooldown, если время сброса неизвестно). */
    limit(e: EngineId, resetAt: string | null, reason: string) {
      setEngine(e, 'exhausted', { resetAt: resetAt ?? new Date(Date.now() + cooldown).toISOString(), reason });
    },
    /** CLI предупредил о близком лимите: low, если движок был ok. */
    warn(e: EngineId, resetAt: string | null) {
      if (engineState(e).state === 'ok') setEngine(e, 'low', { resetAt, reason: 'the CLI warned that the limit is close' });
    },
    /** Ручное управление: PATCH /engines/:id. */
    manual(e: EngineId, state: EngineState['state'], resetAt: string | null) {
      setEngine(e, state, { resetAt: state === 'ok' ? null : resetAt, reason: 'set by the owner', source: 'manual' });
      schedule();
    },
    setPaused(v: boolean) {
      if (paused() !== v) d.db.activity.log('pause', '', v ? 'on' : 'off'); // 6.5: «Why it stalled»
      d.db.settings.set('paused', v ? '1' : '0');
      d.broadcast('control.updated', { paused: v });
      schedule();
    },
    /** Задача доделана — пуш «переключения кончились» снова возможен. */
    taskDone(taskId: string) {
      switchWarned.delete(taskId);
    },
  };
}

export type Scheduler = ReturnType<typeof createScheduler>;
