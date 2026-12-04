// Мои todo (5.2): перекат повторяющихся, undo, напоминания задачи, опоздания; тихие часы и дайджест пушей.
import { describe, expect, it } from 'vitest';
import { toInstant } from '@kityz/core';
import { openDb } from '../src/db.ts';
import { todoService } from '../src/todos.ts';
import { pushService, type PushMessage } from '../src/push.ts';
import type { NotifySettings } from '../src/pushpolicy.ts';

const TZ = 'Europe/Berlin';
const at = (date: string, time: string) => toInstant({ date, time }, TZ);
const S: NotifySettings = { quietHours: '23:00-08:00', weekendQuietUntil: null, defaultReminderTime: '09:00', tz: TZ };

function setup(start = at('2026-10-05', '10:00')) {
  const db = openDb(':memory:');
  let clock = start;
  const pushes: PushMessage[] = [];
  const said: string[] = [];
  const s = todoService({ db, settings: () => S, broadcast: () => {}, notify: (m) => void pushes.push(m), say: (t) => void said.push(t), now: () => clock });
  return { db, s, pushes, said, set: (ms: number) => (clock = ms) };
}

describe('todo: повторы и выполнение', () => {
  it('ежедневная перекатывается, «сделано сегодня» видно, undo возвращает', () => {
    const { s } = setup();
    const t = s.create({ title: 'Зарядка', due: { date: '2026-10-05', time: '08:00' }, repeat: 'FREQ=DAILY' });
    const done = s.complete(t.id)!;
    expect(done.due).toEqual({ date: '2026-10-06', time: '08:00' });
    expect(done.status).toBe('backlog');
    expect(s.today().done.map((x) => [x.title, x.occurrenceDate])).toEqual([['Зарядка', '2026-10-05']]);
    expect(s.undo(t.id)!.due).toEqual({ date: '2026-10-05', time: '08:00' });
    expect(s.today().done).toEqual([]);
  });
  it('просроченная на неделю — только ближайшее будущее вхождение', () => {
    const { s } = setup();
    const t = s.create({ title: 'Полить', due: { date: '2026-09-28', time: '08:00' }, repeat: 'FREQ=DAILY' });
    expect(s.complete(t.id)!.due).toEqual({ date: '2026-10-06', time: '08:00' });
  });
  it('от выполнения: следующий срок от сегодня', () => {
    const { s } = setup();
    const t = s.create({ title: 'Цветы', due: { date: '2026-10-01', time: null }, repeat: 'FREQ=DAILY;INTERVAL=3', repeatFrom: 'completion' });
    expect(s.complete(t.id)!.due).toEqual({ date: '2026-10-08', time: null });
  });
  it('COUNT закончился — done', () => {
    const { s } = setup();
    const t = s.create({ title: 'Курс', due: { date: '2026-10-05', time: null }, repeat: 'FREQ=DAILY;COUNT=2' });
    expect(s.complete(t.id)!.status).toBe('backlog');
    expect(s.complete(t.id)!.status).toBe('done');
  });
  it('разовая — done, undo после 30 с запрещён', () => {
    const { s, set } = setup();
    const t = s.create({ title: 'Хлеб' });
    expect(s.complete(t.id)!.status).toBe('done');
    set(at('2026-10-05', '10:01'));
    expect(() => s.undo(t.id)).toThrow(/Nothing to undo/);
  });
  it('часовой повтор у задачи — отказ', () => {
    const { s } = setup();
    expect(() => s.create({ title: 'x', due: { date: '2026-10-05', time: '10:00' }, repeat: 'FREQ=HOURLY' })).toThrow(/reminders only/);
  });
});

describe('todo: напоминания', () => {
  it('«за день» у «весь день» — накануне в DEFAULT_REMINDER_TIME; смена срока пересчитывает', () => {
    const { s, db } = setup();
    const t = s.create({ title: 'Интернет', due: { date: '2026-11-03', time: null }, reminders: [{ offsetMin: 1440 }] });
    expect(db.reminders.ofTask(t.id)[0]!.dueAt).toBe(new Date(at('2026-11-02', '09:00')).toISOString());
    s.patch(t.id, { due: { date: '2026-11-10', time: '18:00' } });
    expect(db.reminders.ofTask(t.id)[0]!.dueAt).toBe(new Date(at('2026-11-09', '18:00')).toISOString());
  });
  it('выполнение гасит разовые напоминания задачи', () => {
    const { s, db } = setup();
    const t = s.create({ title: 'x', due: { date: '2026-10-06', time: '10:00' }, reminders: [{ offsetMin: 30 }] });
    s.complete(t.id);
    expect(db.reminders.ofTask(t.id)[0]!.status).toBe('done');
  });
  it('повторяющаяся: напоминание едет за новым сроком', () => {
    const { s, db } = setup();
    const t = s.create({ title: 'Miete', due: { date: '2026-11-01', time: '09:00' }, repeat: 'FREQ=MONTHLY;BYMONTHDAY=1', reminders: [{ offsetMin: 1440 }] });
    s.complete(t.id);
    expect(db.reminders.ofTask(t.id)[0]).toMatchObject({ status: 'pending', dueAt: new Date(at('2026-11-30', '09:00')).toISOString() });
  });
  it('опоздание ≤ 12 ч — «(late)», больше — без пуша', async () => {
    const { s, db, pushes } = setup();
    db.reminders.create({ text: 'рано', dueAt: new Date(at('2026-10-05', '06:00')).toISOString() });
    db.reminders.create({ text: 'давно', dueAt: new Date(at('2026-10-04', '08:00')).toISOString() });
    expect(await s.fire(at('2026-10-05', '10:00'))).toBe(2);
    expect(pushes.map((p) => p.body)).toEqual(['рано (late)']);
  });
  it('ежедневное отдельное напоминание остаётся в 08:00 после перехода на зимнее (T1)', async () => {
    const { s, db } = setup(at('2026-10-25', '08:00'));
    const r = db.reminders.create({ text: 'вода', dueAt: new Date(at('2026-10-25', '08:00')).toISOString(), repeat: 'FREQ=DAILY' });
    await s.fire(at('2026-10-25', '08:00'));
    expect(db.reminders.get(r.id)!.dueAt).toBe('2026-10-26T07:00:00.000Z'); // 08:00 по зимнему
  });
});

describe('todo: экран Today', () => {
  it('группы: просроченные, сегодня (сначала со временем), завтра, без даты', () => {
    const { s } = setup();
    s.create({ title: 'old', due: { date: '2026-10-01', time: null } });
    s.create({ title: 'allday', due: { date: '2026-10-05', time: null }, priority: 'high' });
    s.create({ title: '9am', due: { date: '2026-10-05', time: '09:00' } });
    s.create({ title: 'tmr', due: { date: '2026-10-06', time: null } });
    s.create({ title: 'later', due: { date: '2026-10-09', time: null } });
    s.create({ title: 'nodate' });
    const v = s.today();
    expect([v.overdue, v.todayItems, v.tomorrow, v.upcoming, v.nodate].map((g) => g.map((x) => x.title))).toEqual([['old'], ['9am', 'allday'], ['tmr'], ['later'], ['nodate']]);
    expect(s.badge()).toBe(3);
  });
});

describe('todo: секции', () => {
  it('сохраняются по порядку; повтор id, inbox и неверный id — отказ', () => {
    const { s } = setup();
    expect(s.sections()).toEqual([]);
    const list = [{ id: 'work', name: 'Работа' }, { id: 'home', name: 'Дом' }];
    expect(s.setSections(list)).toEqual(list);
    expect(s.sections()).toEqual(list);
    expect(() => s.setSections([...list, { id: 'work', name: 'Again' }])).toThrow(/unique/);
    expect(() => s.setSections([{ id: 'inbox', name: 'Inbox' }])).toThrow(/built in/);
    expect(() => s.setSections([{ id: 'Работа', name: 'Работа' }])).toThrow();
    expect(s.sections()).toEqual(list);
  });
});

describe('пуши: тихие часы, дайджест, лимит', () => {
  const sub = { endpoint: 'https://push.example.com/x', keys: { p256dh: 'k', auth: 'a' } };
  function svc(settings = S) {
    const db = openDb(':memory:');
    db.push.save(sub as never);
    const sent: { m: PushMessage; opts: unknown }[] = [];
    const p = pushService(db, { publicKey: 'p', privateKey: 'k', subject: 'mailto:x@example.com' }, { warn: () => {} }, async (_s, payload, opts) => void sent.push({ m: JSON.parse(payload), opts }), () => settings);
    return { p, sent };
  }
  it('ночью: одобрения ждут, urgent — сразу; в 08:00 один дайджест с правильными счётчиками, дубли по tag схлопнуты', async () => {
    const { p, sent } = svc();
    const night = at('2026-10-07', '03:00');
    await p.notify({ title: 'Dev wants to', body: 'npm i', tag: 'approval-1', kind: 'approval' }, night);
    await p.notify({ title: 'Dev wants to', body: 'npm i again', tag: 'approval-1', kind: 'approval' }, night);
    await p.notify({ title: 'Dev: done', body: 'x', tag: 'j1', kind: 'job' }, night);
    await p.notify({ title: 'Sec: critical', body: 'y', urgent: true }, night);
    expect(sent.map((x) => x.m.title)).toEqual(['Sec: critical']);
    expect(sent[0]!.opts).toEqual({ urgency: 'high', TTL: 86_400 });
    expect(await p.flush(at('2026-10-07', '07:59'))).toBe(0);
    await p.flush(at('2026-10-07', '08:00'));
    expect(sent.at(-1)!.m).toMatchObject({ title: 'While you were asleep', body: '1 approval waiting, 1 run finished', url: '/#/approvals' });
    expect(await p.flush(at('2026-10-07', '08:05'))).toBe(0);
  });
  it('старше 24 ч из очереди выбрасываются', async () => {
    const { p, sent } = svc();
    await p.notify({ title: 'old', body: 'x', kind: 'job' }, at('2026-10-06', '03:00'));
    await p.flush(at('2026-10-07', '12:00'));
    expect(sent).toEqual([]);
  });
  it('днём: не больше 10 за 10 минут, остальное — дайджестом', async () => {
    const { p, sent } = svc();
    const t = at('2026-10-07', '12:00');
    for (let i = 0; i < 12; i++) await p.notify({ title: `m${i}`, body: 'x', tag: `t${i}` }, t + i);
    expect(sent.length).toBe(10);
    await p.flush(t + 10 * 60_000 + 20);
    expect(sent.at(-1)!.m.body).toBe('2 updates');
  });
});

describe('быстрый ввод → создание', () => {
  it('todo со сроком, повтором и напоминанием; отдельное напоминание; пустой заголовок — ошибка', () => {
    const { s, db } = setup();
    const r = s.quick('Miete überweisen jeden 1. um 9 #money !high напомни за день') as { todo: import('@kityz/core').Todo };
    expect(r.todo).toMatchObject({ title: 'Miete überweisen', due: { date: '2026-11-01', time: '09:00' }, repeat: 'FREQ=MONTHLY;BYMONTHDAY=1', list: 'money', priority: 'high' });
    expect(db.reminders.ofTask(r.todo.id)[0]!.dueAt).toBe(new Date(at('2026-10-31', '09:00')).toISOString());
    const w = s.quick('напомни выпить воды каждые 2 часа') as { reminder: string };
    expect(db.reminders.get(w.reminder)).toMatchObject({ text: 'выпить воды', repeat: 'FREQ=HOURLY;INTERVAL=2', taskId: null });
    expect(() => s.quick('tomorrow 10:00')).toThrow(/Add a title/);
  });
});
