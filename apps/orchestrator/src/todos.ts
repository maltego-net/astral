// Today (5.2): мои todo — сроки в USER_TZ, повторы с перекатом, напоминания задачи, группы экрана, тик напоминаний.
// Хранение — строки tasks (assignee = 'me') и reminders; правила дат — core/recurrence, разбор строки — quickadd.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { NewTodo, TodoPatch, TodoSections, type TodoSection, addDays, describeRule, nextOccurrence, parseRule, toInstant, toLocal, type Due, type Todo, type TodayView, type TodoReminderIn } from '@kityz/core';
import type { Db, TodoRow } from './db.ts';
import type { PushMessage } from './push.ts';
import type { NotifySettings } from './pushpolicy.ts';
import { quickAdd } from './quickadd.ts';

export interface TodoDeps {
  db: Db;
  settings: () => NotifySettings;
  broadcast: (type: string, data: unknown) => void;
  notify: (m: PushMessage) => Promise<number> | void;
  /** Сообщение в чат Life (⏰ …). */
  say?: (text: string) => void;
  /** Чип «Overlaps: …» в превью todo со временем (5.3). */
  overlaps?: (due: Due) => { title: string; start: string; end: string }[];
  now?: () => number;
}

const UNDO_MS = 30_000;
const LATE_MS = 12 * 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const bad = (message: string) => Object.assign(new Error(message), { statusCode: 400 });

export function todoService(d: TodoDeps) {
  const now = d.now ?? Date.now;
  const tz = () => d.settings().tz;
  const dueAt = (due: Due | null) => (due ? iso(toInstant(due, tz())) : null);
  /** Момент напоминания «за N минут»: от времени срока, у «весь день» — от DEFAULT_REMINDER_TIME. */
  const offsetAt = (due: Due, offsetMin: number) => toInstant({ date: due.date, time: due.time ?? d.settings().defaultReminderTime }, tz()) - offsetMin * 60_000;

  function view(r: TodoRow): Todo {
    let repeatText: string | null = null;
    try {
      repeatText = r.repeat ? describeRule(r.repeat) : null;
    } catch {}
    return {
      id: r.id, title: r.title, notes: r.details, status: r.status, priority: r.priority,
      due: r.dueDate ? { date: r.dueDate, time: r.dueTime } : null, dueAt: r.dueAt,
      repeat: r.repeat, repeatText, repeatFrom: r.repeatFrom, list: r.list, createdBy: r.createdBy, completedAt: r.completedAt,
      reminders: d.db.reminders.ofTask(r.id).map((x) => ({ id: x.id, offsetMin: x.offsetMin, dueAt: x.dueAt, status: x.status, urgent: x.urgent })),
      createdAt: r.createdAt, updatedAt: r.updatedAt,
    };
  }
  const changed = (id: string) => {
    const r = d.db.todos.get(id);
    d.broadcast('todo.updated', r ? view(r) : { id, deleted: true });
    return r ? view(r) : null;
  };

  /** Напоминания «за N до срока» следуют за сроком; разовые после выполнения гаснут. */
  function syncReminders(id: string) {
    const t = d.db.todos.get(id);
    if (!t) return;
    const due = t.dueDate ? { date: t.dueDate, time: t.dueTime } : null;
    for (const r of d.db.reminders.ofTask(id)) {
      if (t.status === 'done') d.db.reminders.patch(r.id, { status: 'done' });
      else if (r.offsetMin !== null && due) {
        const at = offsetAt(due, r.offsetMin);
        d.db.reminders.patch(r.id, { dueAt: iso(at), status: at > now() ? 'pending' : 'sent' });
      }
    }
  }
  function addReminders(id: string, title: string, due: Due | null, list: TodoReminderIn[], urgent: boolean) {
    for (const r of list.slice(0, 3)) {
      if ('offsetMin' in r) {
        if (!due) throw bad('A reminder “before” needs a due date');
        const at = offsetAt(due, r.offsetMin);
        d.db.reminders.create({ text: title, dueAt: iso(at), taskId: id, offsetMin: r.offsetMin, urgent });
      } else d.db.reminders.create({ text: title, dueAt: iso(toInstant(r.at, tz())), taskId: id, offsetMin: null, urgent });
    }
  }

  function create(input: NewTodo, createdBy = 'me'): Todo {
    const t = NewTodo.parse(input);
    const due = t.due ?? null;
    if (t.repeat && !due) throw bad('A repeating task needs a due date');
    const row = d.db.todos.create({
      title: t.title, details: t.notes ?? '', priority: t.urgent ? 'urgent' : (t.priority ?? 'normal'),
      dueDate: due?.date ?? null, dueTime: due?.time ?? null, dueAt: dueAt(due), repeat: t.repeat ?? null, repeatFrom: t.repeatFrom ?? 'schedule',
      list: t.list ?? 'inbox', createdBy,
    });
    addReminders(row.id, row.title, due, t.reminders ?? [], !!t.urgent || row.priority === 'urgent');
    return changed(row.id)!;
  }

  function patch(id: string, input: TodoPatch): Todo | null {
    const p = TodoPatch.parse(input);
    const t = d.db.todos.get(id);
    if (!t) return null;
    const due = p.due === undefined ? (t.dueDate ? { date: t.dueDate, time: t.dueTime } : null) : p.due;
    const repeat = p.repeat === undefined ? t.repeat : p.repeat;
    if (repeat && !due) throw bad('A repeating task needs a due date');
    if (t.dueDate && due && due.date > t.dueDate) d.db.activity.log('todo_moved', id); // 6.5: «перенесено»
    d.db.todos.update(id, {
      ...(p.title !== undefined && { title: p.title }), ...(p.notes !== undefined && { details: p.notes }),
      ...(p.priority !== undefined && { priority: p.priority }), ...(p.urgent && { priority: 'urgent' as const }),
      ...(p.list !== undefined && { list: p.list }), ...(p.repeatFrom !== undefined && { repeatFrom: p.repeatFrom }),
      ...(p.repeat !== undefined && { repeat: p.repeat }),
      ...(p.due !== undefined && { dueDate: due?.date ?? null, dueTime: due?.time ?? null, dueAt: dueAt(due) }),
    });
    if (p.reminders) {
      for (const r of d.db.reminders.ofTask(id)) d.db.reminders.remove(r.id);
      addReminders(id, p.title ?? t.title, due, p.reminders, (p.priority ?? t.priority) === 'urgent');
    } else {
      // текст напоминания — копия названия: после переименования пуш не должен приходить со старым
      if (p.title !== undefined) for (const r of d.db.reminders.ofTask(id)) d.db.reminders.patch(r.id, { text: p.title });
      syncReminders(id);
    }
    return changed(id);
  }

  /** Выполнить. Повторяющаяся «перекатывается» на ближайшее будущее вхождение; COUNT/UNTIL закончились — done. */
  function complete(id: string): Todo | null {
    const t = d.db.todos.get(id);
    if (!t || t.status === 'done') return t ? view(t) : null;
    const prev = { status: t.status, dueDate: t.dueDate, dueTime: t.dueTime, dueAt: t.dueAt, completedAt: t.completedAt };
    d.db.todos.addCompletion(id, t.dueDate, prev, iso(now()));
    let next: Due | null = null;
    if (t.repeat && t.dueDate) {
      const rule = parseRule(t.repeat);
      const done = d.db.todos.completionCount(id);
      if (!rule.count || done < rule.count) {
        const cur = { date: t.dueDate, time: t.dueTime };
        next = t.repeatFrom === 'completion'
          ? nextOccurrence(rule, { date: toLocal(now(), tz()).date, time: t.dueTime }, toInstant({ date: toLocal(now(), tz()).date, time: '23:59' }, tz()), tz())
          : nextOccurrence(rule, cur, Math.max(now(), toInstant(cur, tz())), tz());
      }
    }
    if (next) d.db.todos.update(id, { dueDate: next.date, dueTime: next.time, dueAt: dueAt(next) });
    else d.db.todos.update(id, { status: 'done', completedAt: iso(now()) });
    syncReminders(id);
    return changed(id);
  }

  /** Отменить последнее выполнение (30 с): вернуть срок и статус как были. */
  function undo(id: string): Todo | null {
    const c = d.db.todos.lastCompletion(id);
    if (!c || now() - Date.parse(c.completedAt) > UNDO_MS) throw Object.assign(new Error('Nothing to undo'), { statusCode: 409 });
    const prev = JSON.parse(c.prev) as Pick<TodoRow, 'status' | 'dueDate' | 'dueTime' | 'dueAt' | 'completedAt'>;
    d.db.todos.update(id, prev);
    d.db.todos.removeCompletion(c.id);
    syncReminders(id);
    return changed(id);
  }

  function snooze(id: string, until: Due): Todo | null {
    return patch(id, { due: until });
  }

  function remove(id: string): boolean {
    const ok = d.db.todos.remove(id);
    if (ok) d.broadcast('todo.updated', { id, deleted: true });
    return ok;
  }

  /** Группы экрана Today одним ответом. */
  function today(days = 7): TodayView {
    const t = now();
    const date = toLocal(t, tz()).date;
    const tomorrow = addDays(date, 1);
    const last = addDays(date, days);
    const open = d.db.todos.list().filter((r) => r.status !== 'done').map(view);
    const byTime = (a: Todo, b: Todo) => (a.due!.time ?? '99').localeCompare(b.due!.time ?? '99') || PRIO[b.priority] - PRIO[a.priority];
    const midnight = toInstant({ date, time: '00:00' }, tz());
    return {
      today: date,
      overdue: open.filter((x) => x.due && x.due.date < date).sort((a, b) => a.due!.date.localeCompare(b.due!.date) || byTime(a, b)),
      todayItems: open.filter((x) => x.due?.date === date).sort(byTime),
      tomorrow: open.filter((x) => x.due?.date === tomorrow).sort(byTime),
      upcoming: open.filter((x) => x.due && x.due.date > tomorrow && x.due.date <= last).sort((a, b) => a.due!.date.localeCompare(b.due!.date) || byTime(a, b)),
      nodate: open.filter((x) => !x.due),
      done: d.db.todos.completedSince(iso(midnight)).map((r) => ({ ...view(r), occurrenceDate: r.occurrenceDate, completedAt: r.doneAt })),
      reminders: d.db.reminders
        .list('pending')
        .filter((r) => !r.taskId && toLocal(Date.parse(r.dueAt), tz()).date === date)
        .map((r) => ({ id: r.id, text: r.text, dueAt: r.dueAt, repeat: r.repeat })),
    };
  }

  /** Сколько невыполненных на сегодня и просроченных — бейдж вкладки Life. */
  const badge = () => {
    const v = today(0);
    return v.overdue.length + v.todayItems.length;
  };

  /** Тик напоминаний: повтор — через nextOccurrence в USER_TZ (T1); опоздание ≤ 12 ч — «(late)», больше — молча. */
  async function fire(at = now()): Promise<number> {
    const due = d.db.reminders.due(at);
    for (const r of due) {
      const late = at - Date.parse(r.dueAt);
      let next = null;
      if (r.repeat) {
        const start = toLocal(Date.parse(r.dueAt), tz());
        const occ = nextOccurrence(r.repeat, start, at, tz());
        next = occ ? d.db.reminders.patch(r.id, { dueAt: iso(toInstant(occ, tz())) }) : d.db.reminders.patch(r.id, { status: 'sent' });
      } else next = d.db.reminders.patch(r.id, { status: 'sent' });
      d.broadcast('reminder.updated', next);
      if (late > LATE_MS && !r.repeat) continue; // проспал больше 12 ч — видно в Overdue, без пуша
      d.say?.(`⏰ ${r.text}`);
      await d.notify({ title: 'Reminder', body: `${r.text}${late > 15 * 60_000 && !r.repeat ? ' (late)' : ''}`, url: '/#/reminders', tag: `reminder-${r.id}`, kind: 'reminder', repeat: r.repeat, urgent: r.urgent });
    }
    return due.length;
  }

  /** До 5.2 у моих задач был только due_at — переводим в местные дату и время один раз при старте. */
  function backfill() {
    for (const r of d.db.todos.withoutLocalDue()) {
      const l = toLocal(Date.parse(r.dueAt!), tz());
      d.db.todos.update(r.id, { dueDate: l.date, dueTime: l.time });
    }
  }

  /** Быстрый ввод: та же строка, тот же разбор, что в превью — todo или отдельное напоминание. */
  function quick(text: string, ignore?: number[]): { todo: Todo } | { reminder: string } {
    const p = quickAdd(text, now(), tz(), ignore);
    if (!p.title) throw bad('Add a title');
    const urgent = p.priority === 'urgent';
    if (p.kind === 'reminder') {
      if (!p.due) throw bad('Add a time: “remind me … at 18:00” or “every 2 hours”');
      const at = p.due.time ? p.due : { date: p.due.date, time: d.settings().defaultReminderTime };
      const r = d.db.reminders.create({ text: p.title, dueAt: iso(toInstant(at, tz())), repeat: p.repeat, urgent });
      d.broadcast('reminder.updated', r);
      return { reminder: r.id };
    }
    return {
      todo: create({
        title: p.title, ...(p.due && { due: p.due }), ...(p.repeat && { repeat: p.repeat }), repeatFrom: p.repeatFrom, ...(p.list && { list: p.list }),
        priority: p.priority, urgent, reminders: p.reminders.map((x) => ('offsetMin' in x ? { offsetMin: x.offsetMin } : { at: { date: x.at.date, time: x.at.time! } })),
      }),
    };
  }

  /** Превью быстрого ввода: разбор и пересечения с календарём (для todo со временем). */
  function parse(text: string, ignore?: number[]) {
    const p = quickAdd(text, now(), tz(), ignore);
    return { ...p, overlaps: p.kind === 'task' && p.due?.time && d.overlaps ? d.overlaps(p.due) : [] };
  }
  /** Открытые мои todo (для календаря и агентов). */
  const open = () => d.db.todos.list().filter((r) => r.status !== 'done').map(view);

  /** Секции задач (дашборд Tasks): порядок и имена хранятся в settings, задачи ссылаются на id через list. */
  function sections(): TodoSection[] {
    try {
      return TodoSections.parse(JSON.parse(d.db.settings.get('todo.sections') ?? '[]'));
    } catch {
      return [];
    }
  }
  function setSections(input: unknown): TodoSection[] {
    const list = TodoSections.parse(input);
    d.db.settings.set('todo.sections', JSON.stringify(list));
    d.broadcast('todo.updated', { sections: true });
    return list;
  }

  return { create, patch, complete, undo, snooze, remove, today, badge, fire, backfill, view, quick, parse, open, sections, setSections };
}
const PRIO = { low: 0, normal: 1, high: 2, urgent: 3 } as const;

export type TodoService = ReturnType<typeof todoService>;

const Id = z.object({ id: z.string().min(1).max(64) });

export function todoRoutes(app: FastifyInstance, s: TodoService) {
  app.get('/todos', async (req) => s.today(z.object({ days: z.coerce.number().int().min(0).max(31).default(7) }).parse(req.query).days));
  app.get('/todos/sections', async () => s.sections());
  app.put('/todos/sections', async (req) => s.setSections(req.body));
  app.post('/todos/parse', async (req) => {
    const b = z.object({ text: z.string().max(500), ignore: z.array(z.number().int()).max(20).optional() }).parse(req.body);
    return s.parse(b.text, b.ignore);
  });
  app.post('/todos', async (req, reply) => reply.code(201).send(s.create(req.body as NewTodo)));
  app.post('/todos/quick', async (req, reply) => {
    const b = z.object({ text: z.string().max(500), ignore: z.array(z.number().int()).max(20).optional() }).parse(req.body);
    return reply.code(201).send(s.quick(b.text, b.ignore));
  });
  app.patch('/todos/:id', async (req, reply) => s.patch(Id.parse(req.params).id, req.body as TodoPatch) ?? reply.code(404).send({ error: 'todo not found' }));
  app.post('/todos/:id/complete', async (req, reply) => s.complete(Id.parse(req.params).id) ?? reply.code(404).send({ error: 'todo not found' }));
  app.post('/todos/:id/undo', async (req, reply) => s.undo(Id.parse(req.params).id) ?? reply.code(404).send({ error: 'todo not found' }));
  app.post('/todos/:id/snooze', async (req, reply) => {
    const b = z.object({ until: z.object({ date: z.string(), time: z.string().nullable() }) }).parse(req.body);
    return s.snooze(Id.parse(req.params).id, b.until) ?? reply.code(404).send({ error: 'todo not found' });
  });
  app.delete('/todos/:id', async (req, reply) => (s.remove(Id.parse(req.params).id) ? { ok: true } : reply.code(404).send({ error: 'todo not found' })));
}
