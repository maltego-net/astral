// «Сильная» задача и праздники котов (шаг 4.5, раздел 10.3).
// strongness — чистая функция; createCelebrations — запись в базу, лимиты, пасхалки (зумис, котопарад) и рассылка в /ui.
import type { Task } from '@kityz/core';
import type { Celebration, Db, Job } from './db.ts';

export interface RoleTrigger {
  /** Чей кот играет ролевую анимацию (не всегда исполнитель: находку празднует тот, кто её нашёл). */
  agent: string;
}
export interface StrongCtx {
  /** Запуски задачи; у эпика — и его подзадач. */
  jobs: readonly Pick<Job, 'status' | 'startedAt' | 'finishedAt'>[];
  kids: readonly Pick<Task, 'status'>[];
  threshold?: number;
  minMinutes?: number;
}
export type StrongTask = Pick<Task, 'status' | 'kind' | 'assignee' | 'title' | 'target' | 'engineSwitches' | 'createdBy'>;

/**
 * Баллы: эпик закрыт целиком 3, находка high/critical исправлена 3, ≥ minMinutes работы агентов 2, ≥ 4 подзадач 1, пережила смену движка 1.
 * ponytail: критерии ревью и merge (2 и 1 балл) — после шага 3.7; security_block в системе пока нет.
 */
export function strongness(task: StrongTask, ctx: StrongCtx): { strong: boolean; score: number; reasons: string[]; role?: RoleTrigger } {
  const threshold = ctx.threshold ?? 3;
  const worked = ctx.jobs.filter((j) => j.startedAt);
  // отменена или закрыта мной без работы агента — не бывает сильной
  if (task.status !== 'done' || !worked.length || task.assignee === 'me') return { strong: false, score: 0, reasons: [] };
  const got: [number, string][] = [];
  const done = ctx.kids.filter((k) => k.status === 'done').length;
  const epicDone = task.kind === 'epic' && done > 0 && ctx.kids.every((k) => k.status === 'done' || k.status === 'cancelled');
  if (epicDone) got.push([3, 'Epic done']);
  const severe = task.kind === 'finding' && /^\[(high|critical)\]/.test(task.title);
  if (severe) got.push([3, 'Vulnerability fixed']);
  const minutes = Math.round(worked.reduce((n, j) => n + (j.finishedAt ? Date.parse(j.finishedAt) - Date.parse(j.startedAt!) : 0), 0) / 60_000);
  if (minutes >= (ctx.minMinutes ?? 30)) got.push([2, `Long haul: ${minutes} min`]);
  if (done >= 4) got.push([1, `${done} subtasks closed`]);
  if (task.engineSwitches > 0) got.push([1, 'Survived an engine switch']);
  got.sort((a, b) => b[0] - a[0]);
  const score = got.reduce((n, [p]) => n + p, 0);
  const strong = score >= threshold;
  const role = !strong
    ? undefined
    : severe && task.createdBy && task.createdBy !== 'me'
    ? { agent: task.createdBy } // Sec выгоняет жука
    : epicDone
    ? { agent: task.assignee } // Lead садится в коробку-трон
    : task.assignee === 'dev' && task.target
    ? { agent: 'dev' } // Dev греется на ноутбуке
    : undefined;
  return { strong, score, reasons: got.map(([, r]) => r), ...(role && { role }) };
}

/** Минуты от полуночи и дата по часам tz. */
export function localClock(at: number, tz: string): { minutes: number; day: string } {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at).map((x) => [x.type, x.value]));
  return { minutes: Number(p.hour) * 60 + Number(p.minute), day: `${p.year}-${p.month}-${p.day}` };
}
/** Окно ночных «зумис»: 02:00–04:30. */
export const isZoomiesTime = (at: number, tz: string) => {
  const m = localClock(at, tz).minutes;
  return m >= 120 && m < 270;
};

export const PARADE_AFTER = 5;
const DAY = 86_400_000;

export interface CelebrationsDeps {
  db: Db;
  broadcast: (type: 'celebrate' | 'easter_egg' | 'task.updated', data: unknown) => void;
  tz: string;
  perDay?: number;
  minGapMs?: number;
  threshold?: number;
  minMinutes?: number;
  now?: () => number;
}

export function createCelebrations(d: CelebrationsDeps) {
  const now = d.now ?? Date.now;
  const perDay = d.perDay ?? 3;
  const gap = d.minGapMs ?? 10 * 60_000;
  const isAgent = (a: string) => a !== 'me';
  const send = (c: Celebration | null) => c && d.broadcast('celebrate', c);

  function parade(ok: boolean) {
    if (!ok) return d.db.easter.set('parade_streak', '0');
    const streak = Number(d.db.easter.get('parade_streak') ?? 0) + 1;
    const last = Number(d.db.easter.get('parade_last') ?? 0);
    if (streak >= PARADE_AFTER && now() - last >= DAY) {
      d.db.easter.set('parade_last', String(now()));
      d.db.easter.set('parade_streak', '0');
      d.broadcast('easter_egg', { kind: 'parade' });
    } else d.db.easter.set('parade_streak', String(streak));
  }

  return {
    /** Задача стала done: оценить один раз, отпраздновать в пределах лимитов, посчитать в котопарад. */
    onTaskChanged(task: Task) {
      if (task.status !== 'done' || task.strongReasons !== null || task.id.startsWith('chat-')) return;
      const kids = d.db.tasks.children(task.id);
      const jobs = [task, ...(task.kind === 'epic' ? kids : [])].flatMap((t) => d.db.jobs.byTask(t.id));
      const r = strongness(task, { jobs, kids, ...(d.threshold && { threshold: d.threshold }), ...(d.minMinutes && { minMinutes: d.minMinutes }) });
      const t = d.db.tasks.setStrong(task.id, r.strong, r.reasons);
      if (t) d.broadcast('task.updated', t);
      if (isAgent(task.assignee)) parade(true);
      if (!r.strong) return;
      const agent = r.role?.agent ?? task.assignee;
      if (!isAgent(agent) || d.db.celebrations.hasFor(task.id)) return;
      // лишнее не празднуется, но причины уже записаны
      const recent = d.db.celebrations.since(agent, new Date(now() - DAY).toISOString());
      if (recent.length >= perDay || (recent.length && now() - Date.parse(recent.at(-1)!) < gap)) return;
      send(d.db.celebrations.add({ agentId: agent, taskId: task.id, kind: r.role ? 'role' : 'prey', reasons: r.reasons }));
    },
    /** Агент закончил запуск задачи: ночью — «зумис», раз за ночь на агента. */
    onAgentFinished(task: Task, agent: string) {
      if (!isZoomiesTime(now(), d.tz) || task.id.startsWith('chat-')) return;
      const night = localClock(now(), d.tz).day;
      if (d.db.easter.get(`zoomies:${agent}`) === night) return;
      d.db.easter.set(`zoomies:${agent}`, night);
      send(d.db.celebrations.add({ agentId: agent, taskId: task.id, kind: 'zoomies', reasons: ['3am zoomies'] }));
    },
    /** Ролевой праздник без «сильной» задачи (5.6: Legal разобрал документ — печать); лимиты те же. */
    role(agent: string, taskId: string, reason: string) {
      if (d.db.celebrations.hasFor(taskId)) return;
      const recent = d.db.celebrations.since(agent, new Date(now() - DAY).toISOString());
      if (recent.length >= perDay || (recent.length && now() - Date.parse(recent.at(-1)!) < gap)) return;
      send(d.db.celebrations.add({ agentId: agent, taskId, kind: 'role', reasons: [reason] }));
    },
    /** Провал запуска или возврат с ревью — котопарад начинается заново. */
    onSetback: () => parade(false),
  };
}
