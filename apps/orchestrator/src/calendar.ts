// Календарь (5.3): подписки iCal (ссылка зашифрована и не покидает сервер), обновление каждые 15 мин с backoff до 6 ч,
// мои события на RRULE-подмножестве 5.2, напоминания событий, объединённый список подписки + события + todo со временем.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  AgentVisibility, EventPatch, LocalDate, NewEvent, NewSource, SourcePatch, addDays, markOverlaps, occurrenceDates, overlapsWith, toInstant, toLocal,
  type CalItem, type CalRange, type CalSource, type Local, type WorkHours,
} from '@kityz/core';
import type { CalEventRow, CalSourceRow, Db } from './db.ts';
import { expandIcs } from './ics.ts';
import { fetchIcs, normalizeIcsUrl, type IcsResult } from './icsfetch.ts';
import type { PushMessage } from './push.ts';
import { quickAdd } from './quickadd.ts';
import { decrypt, encrypt, urlHint } from './secrets.ts';

export interface CalendarDeps {
  db: Db;
  /** SECRETS_KEY; null — подписки не создаются. */
  key: Buffer | null;
  tz: () => string;
  /** Время напоминаний «весь день» (как у todo). */
  reminderTime: () => string;
  workHours?: WorkHours;
  defaultMinutes?: number;
  broadcast: (type: string, data: unknown) => void;
  notify: (m: PushMessage) => Promise<number> | void;
  /** Тесты подменяют сеть. */
  fetch?: (url: string, cond: { etag: string | null; lastModified: string | null }) => Promise<IcsResult>;
  now?: () => number;
}

const REFRESH_MS = 15 * 60_000;
const MAX_BACKOFF_MS = 6 * 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const bad = (message: string, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const dayDiff = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

export function calendarService(d: CalendarDeps) {
  const now = d.now ?? Date.now;
  const tz = () => d.tz();
  const work = d.workHours ?? { from: '07:00', to: '23:00' };
  const defaultMin = d.defaultMinutes ?? 60;
  const load = d.fetch ?? ((url, cond) => fetchIcs(url, cond));
  const today = () => toLocal(now(), tz()).date;

  function view(r: CalSourceRow): CalSource {
    const st = d.db.cal.stats(r.id);
    return {
      id: r.id, name: r.name, kind: r.kind, urlHint: r.urlHint, agentVisibility: r.agentVisibility, defaultReminderMin: r.defaultReminderMin, enabled: r.enabled,
      lastOkAt: r.lastOkAt, lastError: r.lastError, errorCount: r.errorCount, events: st.events, rangeFrom: st.from, rangeTo: st.to, warning: r.warning,
    };
  }
  const sourceChanged = (id: string) => {
    const r = d.db.cal.source(id);
    const v = r ? view(r) : { id, deleted: true };
    d.broadcast('calendar.source.updated', v);
    return v;
  };
  const rangeChanged = () => d.broadcast('calendar.updated', { from: addDays(today(), -30), to: addDays(today(), 180) });

  // ---------------- подписки ----------------

  /** Загрузить и развернуть; ошибка — счётчик, backoff, после 3 подряд — один пуш. Текст ошибки без ссылки. */
  async function refresh(id: string): Promise<CalSource> {
    const r = d.db.cal.source(id);
    if (!r) throw bad('calendar not found', 404);
    let url = '';
    try {
      url = decrypt(d.key, r.urlEnc);
      const res = await load(url, { etag: r.etag, lastModified: r.lastModified });
      if (res.status === 200) {
        const { items, warning } = expandIcs(res.body, { from: addDays(today(), -30), to: addDays(today(), 180) }, tz());
        d.db.cal.replaceOccurrences(id, items);
        d.db.cal.updateSource(id, { etag: res.etag, lastModified: res.lastModified, warning });
        rangeChanged();
      }
      d.db.cal.updateSource(id, { lastOkAt: iso(now()), lastError: null, errorCount: 0, nextFetchAt: iso(now() + REFRESH_MS) });
    } catch (e) {
      const msg = ((e as Error).message || 'Could not load the calendar').split(url || '\u0000').join('[link]').slice(0, 300);
      const n = r.errorCount + 1;
      d.db.cal.updateSource(id, { lastError: msg, errorCount: n, nextFetchAt: iso(now() + Math.min(MAX_BACKOFF_MS, REFRESH_MS * 2 ** (n - 1))) });
      if (n === 3) void d.notify({ title: 'Calendar', body: `${r.name}: ${msg}`, url: '/#/calendar', tag: `calendar-${id}`, kind: 'agent' });
      sourceChanged(id);
      throw bad(msg, (e as { statusCode?: number }).statusCode ?? 502);
    }
    return sourceChanged(id) as CalSource;
  }

  async function addSource(input: unknown): Promise<CalSource> {
    const s = NewSource.parse(input);
    const href = normalizeIcsUrl(s.url).href;
    const row = d.db.cal.createSource({
      name: s.name, kind: s.kind, urlEnc: encrypt(d.key, href), urlHint: urlHint(href),
      agentVisibility: s.agentVisibility ?? (s.kind === 'uni' ? 'full' : 'busy'), defaultReminderMin: s.defaultReminderMin ?? null,
    });
    try {
      return await refresh(row.id);
    } catch (e) {
      d.db.cal.removeSource(row.id); // первая загрузка не удалась — подписки нет, поправлю ссылку и добавлю снова
      sourceChanged(row.id);
      throw e;
    }
  }

  async function patchSource(id: string, input: unknown): Promise<CalSource> {
    const p = SourcePatch.parse(input);
    if (!d.db.cal.source(id)) throw bad('calendar not found', 404);
    const href = p.url ? normalizeIcsUrl(p.url).href : null;
    d.db.cal.updateSource(id, {
      ...(p.name !== undefined && { name: p.name }), ...(p.kind !== undefined && { kind: p.kind }),
      ...(p.agentVisibility !== undefined && { agentVisibility: p.agentVisibility }), ...(p.defaultReminderMin !== undefined && { defaultReminderMin: p.defaultReminderMin }),
      ...(p.enabled !== undefined && { enabled: p.enabled }),
      ...(href && { urlEnc: encrypt(d.key, href), urlHint: urlHint(href), etag: null, lastModified: null, errorCount: 0 }),
    });
    rangeChanged();
    return href ? refresh(id) : (sourceChanged(id) as CalSource);
  }

  function removeSource(id: string): boolean {
    const ok = d.db.cal.removeSource(id);
    if (ok) (sourceChanged(id), rangeChanged());
    return ok;
  }

  // ---------------- мои события ----------------

  /** Конец по умолчанию: со временем — +EVENT_DEFAULT_MINUTES (может перейти через полночь), весь день — тот же день. */
  function endOf(start: Local, end: Local | null | undefined): Local {
    if (end) return end;
    if (!start.time) return { date: start.date, time: null };
    const l = toLocal(toInstant(start, tz()) + defaultMin * 60_000, tz());
    return { date: l.date, time: l.time };
  }

  /** Вхождения моего события, пересекающие [from, to] (местные даты). */
  function occurrencesOf(e: CalEventRow, from: string, to: string): { date: string; endDate: string }[] {
    const span = dayDiff(e.startDate, e.endDate);
    const starts = e.repeat ? occurrenceDates(e.repeat, e.startDate, addDays(from, -span), to) : e.startDate <= to && e.endDate >= from ? [e.startDate] : [];
    return starts.filter((s) => !e.exdates.includes(s)).map((s) => ({ date: s, endDate: addDays(s, span) }));
  }
  const instants = (e: CalEventRow, o: { date: string; endDate: string }) =>
    e.startTime
      ? [toInstant({ date: o.date, time: e.startTime }, tz()), toInstant({ date: o.endDate, time: e.endTime ?? e.startTime }, tz())]
      : [toInstant({ date: o.date, time: '00:00' }, tz()), toInstant({ date: addDays(o.endDate, 1), time: '00:00' }, tz())];

  /** Напоминание «за N минут» — к ближайшему будущему вхождению; у «весь день» — от времени напоминаний. Нет будущих — как есть. */
  function syncReminders(e: CalEventRow) {
    const from = today();
    const occ = occurrencesOf(e, from, addDays(from, 400));
    for (const r of d.db.reminders.ofEvent(e.id)) {
      const off = (r.offsetMin ?? 0) * 60_000;
      const at = occ.map((o) => (e.startTime ? instants(e, o)[0]! : toInstant({ date: o.date, time: d.reminderTime() }, tz())) - off).find((t) => t > now());
      if (at !== undefined && (r.dueAt !== iso(at) || r.status !== 'pending')) d.db.reminders.patch(r.id, { dueAt: iso(at), status: 'pending' });
    }
  }
  function setReminders(e: CalEventRow, offsets: number[]) {
    for (const r of d.db.reminders.ofEvent(e.id)) d.db.reminders.remove(r.id);
    for (const off of [...new Set(offsets)].slice(0, 3)) d.db.reminders.create({ text: e.title, dueAt: iso(now() + 365 * 86_400_000), eventId: e.id, offsetMin: off });
    syncReminders(e);
  }

  function eventView(e: CalEventRow) {
    return { ...e, reminders: d.db.reminders.ofEvent(e.id).map((r) => ({ id: r.id, offsetMin: r.offsetMin, dueAt: r.dueAt, status: r.status })) };
  }

  function createEvent(input: unknown, createdBy = 'me') {
    const e = NewEvent.parse(input);
    const end = endOf(e.start, e.end);
    const row = d.db.cal.createEvent({
      title: e.title, startDate: e.start.date, startTime: e.start.time, endDate: end.date, endTime: end.time,
      repeat: e.repeat ?? null, location: e.location ?? '', notes: e.notes ?? '', createdBy,
    });
    if (e.reminders?.length) setReminders(row, e.reminders);
    rangeChanged();
    return eventView(row);
  }

  function patchEvent(id: string, input: unknown) {
    const p = EventPatch.parse(input);
    const cur = d.db.cal.event(id);
    if (!cur) return null;
    const start = p.start ?? { date: cur.startDate, time: cur.startTime };
    // новый старт без нового конца — длительность сохраняется
    const end = p.end !== undefined ? endOf(start, p.end) : p.start ? shift(cur, start) : { date: cur.endDate, time: cur.endTime };
    const v = NewEvent.safeParse({ title: p.title ?? cur.title, start, end });
    if (!v.success) throw bad(v.error.issues[0]?.message ?? 'invalid event');
    const row = d.db.cal.updateEvent(id, {
      ...(p.title !== undefined && { title: p.title }), ...(p.location !== undefined && { location: p.location }), ...(p.notes !== undefined && { notes: p.notes }),
      ...(p.repeat !== undefined && { repeat: p.repeat }),
      startDate: start.date, startTime: start.time, endDate: end.date, endTime: end.time,
    })!;
    if (p.reminders) setReminders(row, p.reminders);
    else {
      for (const r of d.db.reminders.ofEvent(id)) d.db.reminders.patch(r.id, { text: row.title });
      syncReminders(row);
    }
    rangeChanged();
    return eventView(row);
  }
  function shift(cur: CalEventRow, start: Local): Local {
    if (!cur.startTime || !start.time) return { date: addDays(start.date, dayDiff(cur.startDate, cur.endDate)), time: start.time ? endOf(start, null).time : null };
    const len = toInstant({ date: cur.endDate, time: cur.endTime ?? cur.startTime }, tz()) - toInstant({ date: cur.startDate, time: cur.startTime }, tz());
    const l = toLocal(toInstant(start, tz()) + len, tz());
    return { date: l.date, time: l.time };
  }

  function removeEvent(id: string): boolean {
    const ok = d.db.cal.removeEvent(id);
    if (ok) rangeChanged();
    return ok;
  }

  /** Удалить одно вхождение повторяющегося (exdates); у разового — удалить событие. */
  function skip(id: string, date: string) {
    const e = d.db.cal.event(id);
    if (!e) return null;
    if (!e.repeat) return removeEvent(id) ? { deleted: true } : null;
    const row = d.db.cal.updateEvent(id, { exdates: [...new Set([...e.exdates, LocalDate.parse(date)])] })!;
    syncReminders(row);
    rangeChanged();
    return eventView(row);
  }

  // ---------------- объединённый список ----------------

  /** Подписки + мои события + мои todo со временем в [from, to] (местные даты), с пересечениями. */
  function range(from: string, to: string, opts: { todos?: Todo[]; maxDays?: number } = {}): CalRange {
    if (to < from) throw bad('"to" is before "from"');
    if (dayDiff(from, to) + 1 > (opts.maxDays ?? 62)) throw bad(`At most ${opts.maxDays ?? 62} days at once`);
    const a = toInstant({ date: from, time: '00:00' }, tz());
    const b = toInstant({ date: addDays(to, 1), time: '00:00' }, tz());
    const sources = d.db.cal.sources();
    const byId = new Map(sources.map((s) => [s.id, s]));
    const items: CalItem[] = [];
    for (const o of d.db.cal.occurrences(iso(a), iso(b))) {
      const s = byId.get(o.sourceId)!;
      const local = (t: string) => (o.allDay ? null : toLocal(Date.parse(t), tz()).time);
      items.push({
        id: `occ:${o.sourceId}:${o.uid}:${o.startAt}`, kind: 'event', source: o.sourceId, sourceKind: s.kind, sourceName: s.name,
        title: o.title, location: o.location, description: o.description, start: o.startAt, end: o.endAt, allDay: o.allDay,
        startDate: o.startDate, endDate: o.endDate, startTime: local(o.startAt), endTime: local(o.endAt), busy: o.transp !== 'TRANSPARENT', uid: o.uid,
      });
    }
    for (const e of d.db.cal.events()) {
      for (const o of occurrencesOf(e, from, to)) {
        const [s, t] = instants(e, o) as [number, number];
        items.push({
          id: `ev:${e.id}:${o.date}`, kind: 'event', source: 'mine', sourceKind: 'mine', sourceName: 'Mine', title: e.title, location: e.location || null,
          description: e.notes || null, start: iso(s), end: iso(t), allDay: !e.startTime, startDate: o.date, endDate: o.endDate,
          startTime: e.startTime, endTime: e.startTime ? e.endTime : null, busy: true, eventId: e.id, occurrenceDate: o.date, repeat: e.repeat, createdBy: e.createdBy,
        });
      }
    }
    for (const t of opts.todos ?? []) {
      if (!t.due?.time || t.due.date < from || t.due.date > to) continue;
      const s = toInstant(t.due, tz());
      items.push({
        id: `todo:${t.id}`, kind: 'todo', source: 'todo', sourceKind: 'todo', sourceName: 'Todo', title: t.title, location: null, description: null,
        start: iso(s), end: iso(s + 30 * 60_000), allDay: false, startDate: t.due.date, endDate: t.due.date, startTime: t.due.time, endTime: null,
        busy: false, todoId: t.id, done: t.status === 'done', createdBy: t.createdBy ?? 'me',
      });
    }
    items.sort((x, y) => x.start.localeCompare(y.start) || Number(y.allDay) - Number(x.allDay));
    return {
      from, to, tz: tz(), items: markOverlaps(items), workHours: work,
      sources: [{ id: 'mine', name: 'Mine', kind: 'mine' as const }, ...sources.filter((s) => s.enabled).map((s) => ({ id: s.id, name: s.name, kind: s.kind })), { id: 'todo', name: 'Todo', kind: 'todo' as const }],
    };
  }

  /** Чип «Overlaps: Lecture 10:00–11:30» при создании события или todo со временем. */
  function overlaps(start: Local, end?: Local | null): { title: string; start: string; end: string }[] {
    if (!start.time) return [];
    const s = toInstant(start, tz());
    const e = end?.time ? toInstant(end, tz()) : start.time && end === null ? s + defaultMin * 60_000 : s + 1;
    const r = range(start.date, end?.date && end.date > start.date ? end.date : start.date);
    return overlapsWith(r.items, s, e).map((i) => ({ title: i.title, start: i.startTime ?? '', end: i.endTime ?? '' }));
  }

  /** Быстрый ввод события: та же строка, тот же разбор, что в превью. */
  function quick(text: string, ignore?: number[]) {
    const p = quickAdd(text, now(), tz(), ignore, 'event');
    if (!p.title) throw bad('Add a title');
    if (!p.due) throw bad('Add a date: “Zahnarzt Do 10:30-11:15” or “trip 12.11–15.11”');
    return createEvent({
      title: p.title, start: p.due, end: p.end, ...(p.repeat && { repeat: p.repeat }),
      reminders: p.reminders.flatMap((r) => ('offsetMin' in r ? [r.offsetMin] : [])),
    });
  }
  const parse = (text: string, ignore?: number[]) => {
    const p = quickAdd(text, now(), tz(), ignore, 'event');
    return { ...p, overlaps: p.due ? overlaps(p.due, p.end) : [] };
  };

  // ---------------- таймер ----------------

  /** Напоминания подписок «за N минут до каждой пары»: на 2 дня вперёд, без повторов (уникальный ключ вхождения). */
  function syncSourceReminders() {
    const t = now();
    const keys = d.db.reminders.occKeys();
    const sources = new Map(d.db.cal.sources().filter((s) => s.enabled && s.defaultReminderMin !== null).map((s) => [s.id, s]));
    if (!sources.size) return;
    for (const o of d.db.cal.occurrences(iso(t), iso(t + 2 * 86_400_000))) {
      const s = sources.get(o.sourceId);
      if (!s || o.allDay) continue;
      const key = `occ:${o.sourceId}:${o.uid}:${o.startAt}`;
      const at = Date.parse(o.startAt) - s.defaultReminderMin! * 60_000;
      if (at <= t || keys.has(`${key}|${s.defaultReminderMin}`)) continue;
      d.db.reminders.create({ text: o.title, dueAt: iso(at), eventId: key, offsetMin: s.defaultReminderMin });
    }
  }

  /** Раз в минуту: обновить подписки, у которых подошёл срок; перевести напоминания повторяющихся событий на следующее вхождение. */
  async function tick() {
    for (const s of d.db.cal.sources()) {
      if (s.enabled && (!s.nextFetchAt || Date.parse(s.nextFetchAt) <= now())) await refresh(s.id).catch(() => {});
    }
    for (const e of d.db.cal.events()) if (e.repeat) syncReminders(e);
    syncSourceReminders();
  }

  return {
    sources: () => d.db.cal.sources().map(view), addSource, patchSource, removeSource, refresh,
    event: (id: string) => {
      const e = d.db.cal.event(id);
      return e ? eventView(e) : null;
    },
    createEvent, patchEvent, removeEvent, skip, range, overlaps, quick, parse, tick,
    hide: (sourceId: string, uid: string) => (d.db.cal.hide(sourceId, uid), rangeChanged()),
    /** Для агентов: видимость источника. */
    visibility: (sourceId: string): z.infer<typeof AgentVisibility> => (sourceId === 'mine' || sourceId === 'todo' ? 'full' : (d.db.cal.source(sourceId)?.agentVisibility ?? 'hidden')),
  };
}
type Todo = import('@kityz/core').Todo;
export type CalendarService = ReturnType<typeof calendarService>;

const Id = z.object({ id: z.string().min(1).max(64) });
const Text = z.object({ text: z.string().max(500), ignore: z.array(z.number().int()).max(20).optional() });

export function calendarRoutes(app: FastifyInstance, s: CalendarService, todos: () => Todo[]) {
  app.get('/calendar/sources', async () => s.sources());
  app.post('/calendar/sources', async (req, reply) => reply.code(201).send(await s.addSource(req.body)));
  app.patch('/calendar/sources/:id', async (req) => s.patchSource(Id.parse(req.params).id, req.body));
  app.delete('/calendar/sources/:id', async (req, reply) => (s.removeSource(Id.parse(req.params).id) ? { ok: true } : reply.code(404).send({ error: 'calendar not found' })));
  app.post('/calendar/sources/:id/refresh', async (req) => s.refresh(Id.parse(req.params).id));
  app.get('/calendar/range', async (req) => {
    const q = z.object({ from: LocalDate, to: LocalDate }).parse(req.query);
    return s.range(q.from, q.to, { todos: todos() });
  });
  app.post('/calendar/hidden', async (req) => {
    const b = z.object({ sourceId: z.string().min(1).max(64), uid: z.string().min(1).max(500) }).parse(req.body);
    s.hide(b.sourceId, b.uid);
    return { ok: true };
  });
  app.post('/events/parse', async (req) => {
    const b = Text.parse(req.body);
    return s.parse(b.text, b.ignore);
  });
  app.post('/events/quick', async (req, reply) => {
    const b = Text.parse(req.body);
    return reply.code(201).send(s.quick(b.text, b.ignore));
  });
  app.get('/events/:id', async (req, reply) => s.event(Id.parse(req.params).id) ?? reply.code(404).send({ error: 'event not found' }));
  app.post('/events', async (req, reply) => reply.code(201).send(s.createEvent(req.body)));
  app.patch('/events/:id', async (req, reply) => s.patchEvent(Id.parse(req.params).id, req.body) ?? reply.code(404).send({ error: 'event not found' }));
  app.delete('/events/:id', async (req, reply) => (s.removeEvent(Id.parse(req.params).id) ? { ok: true } : reply.code(404).send({ error: 'event not found' })));
  app.post('/events/:id/skip', async (req, reply) => s.skip(Id.parse(req.params).id, z.object({ date: LocalDate }).parse(req.body).date) ?? reply.code(404).send({ error: 'event not found' }));
}
