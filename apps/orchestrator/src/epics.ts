// Эпики (шаг 3.6): Lead планирует подзадачи, я одобряю план один раз, дальше задачи стартуют сами по зависимостям.
// Lead просыпается только от событий эпика (подзадача blocked / failed, всё готово), с debounce и лимитом в сутки.
import type { Approval, Task } from '@kityz/core';
import type { Db, Job, JobKind, Message } from './db.ts';
import type { Agents } from './personas.ts';
import type { PushMessage } from './push.ts';
import type { UiDelta } from './ui.ts';

export interface EpicOptions {
  /** Подзадач в плане (EPIC_MAX_SUBTASKS, по умолчанию 8). */
  maxSubtasks?: number | undefined;
  /** События эпика копятся столько, прежде чем разбудить Lead (LEAD_DEBOUNCE_MIN, по умолчанию 10 мин). */
  debounceMs?: number | undefined;
  /** Пробуждений координации на эпик в сутки (LEAD_WAKES_PER_EPIC_DAY, по умолчанию 6). */
  wakesPerDay?: number | undefined;
}

export interface EpicDeps extends EpicOptions {
  db: Db;
  agents: Agents;
  enqueue: (task: Task, o: { kind: JobKind; note?: string }) => { job: Job } | { code: number; error: string };
  notify: (m: PushMessage) => void;
  addMessage: (m: { thread: string; author: string; text: string; taskId?: string | null }) => Message;
  broadcast: (type: UiDelta, data: unknown) => void;
  log: (msg: string, o?: object) => void;
  now?: () => number;
}

const EPIC_KINDS: JobKind[] = ['plan', 'coordinate', 'final'];
/** Зависимость выполнена: задача готова или ждёт моего ревью (вердикт ревью агентов — шаг 3.7). */
const FINISHED = new Set(['done', 'review']);
const PLAN_TTL_MS = 30 * 86_400_000; // одобрение плана ждёт меня, а не агента: срок — для порядка

export function createEpics(d: EpicDeps) {
  const max = d.maxSubtasks ?? 8;
  const debounce = d.debounceMs ?? 10 * 60_000;
  const wakesPerDay = d.wakesPerDay ?? 6;
  const now = d.now ?? Date.now;
  const name = (id: string) => d.agents.get(id as never)?.persona.name ?? id;

  const epicOf = (t: Task): Task | null => {
    const p = t.parentId ? d.db.tasks.get(t.parentId) : null;
    return p?.kind === 'epic' ? p : null;
  };
  const isOpen = (t: Task) => t.status !== 'done' && t.status !== 'cancelled';
  const busy = (taskId: string) => d.db.jobs.byTask(taskId).some((j) => j.status === 'queued' || j.status === 'running');
  /** Подзадачи, которые реально в работе (не предложенные и не отменённые). */
  const live = (epic: Task) => d.db.tasks.children(epic.id).filter((t) => t.status !== 'cancelled' && t.status !== 'proposed');
  const pendingPlan = (epic: Task) => d.db.approvals.byTask(epic.id).some((a) => a.kind === 'plan' && a.status === 'pending');
  const update = (id: string, p: Parameters<Db['tasks']['setRun']>[1]) => {
    const t = d.db.tasks.setRun(id, p);
    if (t) d.broadcast('task.updated', t);
  };

  /** Какой запуск Lead это по смыслу: продолжение и ответ наследуют вид запуска, который продолжают. */
  function epicKind(job: Job): JobKind {
    for (let j: Job | null = job, n = 0; j && n < 20; j = j.prevJobId ? d.db.jobs.get(j.prevJobId) : null, n++) if (EPIC_KINDS.includes(j.kind)) return j.kind;
    return 'plan';
  }

  /** Задачи одобренного плана: стартуют, когда готовы зависимости; пока нет — blocked_reason. */
  function autoRun() {
    for (const t of d.db.tasks.autoRunnable()) {
      if (busy(t.id)) continue;
      const waiting = t.dependsOn.map((id) => d.db.tasks.get(id)).filter((x) => !x || !FINISHED.has(x.status));
      if (waiting.length) {
        const reason = `depends_on: ${waiting.map((x) => x?.title ?? '?').join(', ')}`.slice(0, 300);
        if (t.blockedReason !== reason) update(t.id, { blockedReason: reason });
        continue;
      }
      const r = d.enqueue(t, { kind: 'run' });
      if ('error' in r) d.log('auto-run failed', { taskId: t.id, error: r.error });
    }
  }

  /** Есть события и прошёл debounce → координация; лимит в сутки → эпик blocked и один пуш. */
  function maybeWake(epic: Task) {
    if (!isOpen(epic) || busy(epic.id) || pendingPlan(epic)) return;
    const events = d.db.epicEvents.pending(epic.id);
    if (!events.length || now() - Date.parse(events[0]!.createdAt) < debounce) return;
    const since = now() - 86_400_000;
    const wakes = d.db.jobs.byTask(epic.id).filter((j) => j.kind === 'coordinate' && Date.parse(j.createdAt) >= since).length;
    if (wakes >= wakesPerDay) {
      if (epic.status === 'blocked') return; // уже сообщили
      const t = d.db.tasks.patch(epic.id, { status: 'blocked' });
      if (t) d.broadcast('task.updated', t);
      update(epic.id, { blockedReason: `${name(epic.assignee)} woke up ${wakes} times in 24 h for this epic; waiting for you` });
      d.notify({ title: `Epic paused: ${name(epic.assignee)} woke up ${wakes} times today`, body: epic.title, url: `/#/tasks/${epic.id}`, tag: `epic-wakes-${epic.id}` });
      return;
    }
    const r = d.enqueue(epic, { kind: 'coordinate' });
    if ('error' in r) d.log('coordination failed to start', { epicId: epic.id, error: r.error });
  }

  /** Всё закрыто → итоговый запуск; иначе — разбудить, если накопились события. */
  function progress(epic: Task) {
    autoRun();
    if (!isOpen(epic) || busy(epic.id) || pendingPlan(epic)) return;
    const kids = live(epic);
    const finalDone = d.db.jobs.byTask(epic.id).some((j) => j.kind === 'final' && j.status === 'done');
    if (kids.length && kids.every((t) => FINISHED.has(t.status)) && !finalDone) {
      const r = d.enqueue(epic, { kind: 'final' });
      if ('error' in r) d.log('final run failed to start', { epicId: epic.id, error: r.error });
      return;
    }
    maybeWake(epic);
  }

  function event(epic: Task, text: string) {
    d.db.epicEvents.add(epic.id, text.slice(0, 1_000));
    progress(epic);
  }

  /** Запуск Lead по эпику закончился: план → одобрение мне; итог → эпик на ревью. */
  function afterEpicJob(job: Job, epic: Task) {
    if (job.status !== 'done') return;
    const kind = epicKind(job);
    if (kind === 'final') {
      const t = d.db.tasks.patch(epic.id, { status: 'review' });
      if (t) d.broadcast('task.updated', t);
      update(epic.id, { blockedReason: null });
      return;
    }
    const proposed = d.db.tasks.children(epic.id).filter((t) => t.status === 'proposed');
    if (!proposed.length) return progress(epic);
    if (pendingPlan(epic)) return;
    const a = d.db.approvals.create({
      jobId: job.id,
      agent: epic.assignee,
      kind: 'plan',
      text: `Plan: ${epic.title}`,
      details: d.db.handoffs.latest(epic.id)?.content ?? job.summary ?? undefined,
      taskId: epic.id,
      category: 'plan',
      expiresAt: new Date(now() + PLAN_TTL_MS).toISOString(),
    });
    d.broadcast('approval.updated', a);
    update(epic.id, { blockedReason: 'waiting for the plan approval' });
    d.notify({ title: `${name(epic.assignee)}: the plan is ready`, body: `${epic.title} — tasks: ${proposed.length}`, url: `/#/approvals/${a.id}`, tag: `plan-${epic.id}`, kind: 'approval' });
  }

  return {
    epicOf,
    autoRun,
    /** Промпт запуска Lead по эпику; координация забирает накопленные события. */
    prompt(job: Job, epic: Task): string {
      const kind = epicKind(job);
      const kids = d.db.tasks.children(epic.id);
      const title = (id: string) => kids.find((k) => k.id === id)?.title ?? id;
      const tree = kids.length
        ? kids
            .map((t) => `- ${t.id} [${t.status}] ${name(t.assignee)} (${t.assignee}): ${t.title}${t.dependsOn.length ? ` — after ${t.dependsOn.map(title).join(', ')}` : ''}${t.blockedReason ? ` — ${t.blockedReason}` : ''}`)
            .join('\n')
        : '(none yet)';
      const goal = `# Epic: ${epic.title}\n\n${epic.details || '(no details)'}`;
      if (kind === 'plan')
        return `${goal}

## Your job now: plan this epic
1. Read the repository first (README, structure, tests) and the epic above.
2. Split the work into tasks of 1-3 agent hours, each with a verifiable result. Create each with create_task (assignee: dev for code, design for UI and frontend, sec for an audit when the epic touches auth, secrets, network or user input). Put dependencies into depends_on with ids returned by earlier create_task calls.
3. At most ${max} tasks. Do not create tasks for the sake of tasks; do not write code yourself.
4. Save the plan with write_handoff: ## Goal (the epic goal), ## Done (the task list in order, with ids and who does what), ## Next (what starts first), ## Open questions (risks).
The tasks stay "proposed" until the owner approves the plan; then they start on their own in dependency order.${job.note ? `\n\n## The owner rejected the previous plan\n${job.note}\nThe proposed tasks of that plan are cancelled; make a new plan.` : ''}

## Existing subtasks
${tree}`;
      if (kind === 'coordinate') {
        const events = d.db.epicEvents.pending(epic.id);
        d.db.epicEvents.consume(epic.id, job.id);
        return `${goal}

## Your job now: coordinate
Something happened in the epic:
${events.map((e) => `- ${e.createdAt.slice(0, 16).replace('T', ' ')} ${e.text}`).join('\n') || '- (no new events)'}

## Subtasks
${tree}

Read your inbox and the handoffs of the affected tasks. Then do the smallest thing that unblocks the epic: answer with send_message, change a task with update_task, add a task with create_task (new tasks need the owner's approval of the plan again), or ask the owner with ask_boss. Do not write code. End with 2-4 lines: what you decided.`;
      }
      // клон Lead — текущая ветка репо: работы подзадач там нет, поэтому итоги их запусков — прямо в промпте
      const results = kids
        .filter((t) => t.status !== 'cancelled' && t.status !== 'proposed')
        .map((t) => `### ${t.title} (${name(t.assignee)})${t.branch ? `\nBranch: ${t.branch} (in your clone: origin/${t.branch})` : ''}\n${d.db.jobs.byTask(t.id).findLast((j) => j.status === 'done')?.summary?.slice(0, 1_500) ?? '(no summary)'}`)
        .join('\n\n');
      return `${goal}

## Your job now: wrap up
All subtasks are finished:
${tree}

## What the team reported
${results}

Your clone shows the current branch of the repository; the work of the subtasks is on their branches listed above. Write the epic summary with write_handoff (## Goal, ## Done, ## Next — what the owner should check or merge, ## Open questions). Your final reply (3-6 lines) goes to the owner.`;
    },
    /** Запуск закончился (после общей обработки в app). */
    onJobFinished(job: Job) {
      const task = d.db.tasks.get(job.taskId);
      if (!task) return;
      if (task.kind === 'epic') return afterEpicJob(job, task);
      const epic = epicOf(task);
      if (!epic) return autoRun();
      if (job.status === 'failed') return event(epic, `${task.title} (${name(task.assignee)}) failed: ${job.error?.slice(0, 300) ?? 'unknown error'}`);
      if (task.status === 'blocked') return event(epic, `${task.title} (${name(task.assignee)}) is blocked: ${task.blockedReason ?? ''}`);
      progress(epic);
    },
    /** Статус задачи сменили (агент через update_task или я); действия самого Lead его не будят. */
    onTaskChanged(task: Task, by: string) {
      const epic = epicOf(task);
      if (!epic) return autoRun();
      if (task.status === 'blocked' && by !== epic.assignee) return event(epic, `${task.title} (${name(task.assignee)}) is blocked${by === 'me' ? ' by the owner' : ''}`);
      progress(epic);
    },
    /** Я ответил на план: approve — выбранные задачи в работу (auto_run), deny — новое планирование с комментарием. */
    onPlanAnswer(a: Approval, exclude: string[]) {
      const epic = a.taskId ? d.db.tasks.get(a.taskId) : null;
      if (!epic) return;
      const proposed = d.db.tasks.children(epic.id).filter((t) => t.status === 'proposed').map((t) => t.id);
      if (a.status === 'approved') {
        const off = proposed.filter((id) => exclude.includes(id));
        d.db.tasks.approvePlan(proposed.filter((id) => !off.includes(id)), off);
        update(epic.id, { blockedReason: null });
        d.addMessage({ thread: epic.assignee, author: 'me', text: `Plan approved: ${proposed.length - off.length} tasks start in dependency order${off.length ? ` (${off.length} left out)` : ''}.`, taskId: epic.id });
      } else {
        d.db.tasks.approvePlan([], proposed);
        const r = d.enqueue(epic, { kind: 'plan', note: a.answer ?? 'Rework the plan.' });
        if ('error' in r) d.log('replanning failed to start', { epicId: epic.id, error: r.error });
      }
      for (const id of proposed) {
        const t = d.db.tasks.get(id);
        if (t) d.broadcast('task.updated', t);
      }
      progress(epic);
    },
    /** Тик планировщика: debounce истёк — будим; зависимости могли освободиться. */
    tick() {
      for (const id of d.db.epicEvents.epicsWithPending()) {
        const epic = d.db.tasks.get(id);
        if (epic) maybeWake(epic);
      }
      autoRun();
    },
  };
}
export type Epics = ReturnType<typeof createEpics>;
