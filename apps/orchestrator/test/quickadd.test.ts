// Таблица быстрого ввода (5.2 §3): «сейчас» — понедельник 2026-10-05 10:00 Europe/Berlin.
import { describe, expect, it } from 'vitest';
import { toInstant } from '@kityz/core';
import { quickAdd, type Parsed } from '../src/quickadd.ts';

const TZ = 'Europe/Berlin';
const NOW = toInstant({ date: '2026-10-05', time: '10:00' }, TZ);
const q = (s: string, now = NOW) => quickAdd(s, now, TZ);

type Row = [string, Partial<Pick<Parsed, 'title' | 'due' | 'repeat' | 'list' | 'priority' | 'kind' | 'repeatFrom'>> & { reminders?: Parsed['reminders'] }];
const D = (date: string, time: string | null = null) => ({ date, time });

const ROWS: Row[] = [
  // английский
  ['pay internet tomorrow 10:00', { title: 'pay internet', due: D('2026-10-06', '10:00') }],
  ['call mom on friday at 18:00', { title: 'call mom', due: D('2026-10-09', '18:00') }],
  ['buy milk', { title: 'buy milk', due: null }],
  ['buy milk today', { title: 'buy milk', due: D('2026-10-05') }],
  ['dentist next tuesday 9am', { title: 'dentist', due: D('2026-10-13', '09:00') }],
  ['submit report on 2026-10-20', { title: 'submit report', due: D('2026-10-20') }],
  ['pay internet every month on 3rd remind 1 day before', { title: 'pay internet', repeat: 'FREQ=MONTHLY;BYMONTHDAY=3', due: D('2026-11-03'), reminders: [{ offsetMin: 1440 }] }],
  ['standup every weekday 9:30', { title: 'standup', repeat: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR', due: D('2026-10-06', '09:30') }], // 09:30 сегодня уже прошло
  ['gym every monday and thursday 19:00', { title: 'gym', repeat: 'FREQ=WEEKLY;BYDAY=MO,TH', due: D('2026-10-05', '19:00') }],
  ['water plants every 3 days after done', { title: 'water plants', repeat: 'FREQ=DAILY;INTERVAL=3', repeatFrom: 'completion' }],
  ['taxes every year !high #admin', { title: 'taxes', repeat: 'FREQ=YEARLY', priority: 'high', list: 'admin' }],
  ['fix bike !low', { title: 'fix bike', priority: 'low' }],
  ['urgent thing !urgent', { title: 'urgent thing', priority: 'urgent' }],
  ['thing !!', { title: 'thing', priority: 'high' }],
  ['thing !!!', { title: 'thing', priority: 'urgent' }],
  ['meeting tomorrow 15:00 remind 30m before', { title: 'meeting', due: D('2026-10-06', '15:00'), reminders: [{ offsetMin: 30 }] }],
  ['flight on friday remind 18:00', { title: 'flight', due: D('2026-10-09'), reminders: [{ at: D('2026-10-09', '18:00') }] }],
  ['remind me to drink water every 2 hours', { kind: 'reminder', title: 'drink water', repeat: 'FREQ=HOURLY;INTERVAL=2' }],
  ['clean every week #personal', { title: 'clean', repeat: 'FREQ=WEEKLY', list: 'personal' }],
  ['rent every month on the last day', { title: 'rent', repeat: 'FREQ=MONTHLY;BYMONTHDAY=-1', due: D('2026-10-31') }],
  // русский
  ['позвонить маме в пятницу в 18:00', { title: 'позвонить маме', due: D('2026-10-09', '18:00') }],
  ['позвонить в Techniker завтра 10:00 !high #admin', { title: 'позвонить в Techniker', due: D('2026-10-06', '10:00'), priority: 'high', list: 'admin' }],
  ['полить цветы каждые 3 дня после выполнения', { title: 'полить цветы', repeat: 'FREQ=DAILY;INTERVAL=3', repeatFrom: 'completion' }],
  ['встреча 25.10 в 2:30', { title: 'встреча', due: D('2026-10-25', '02:30') }],
  ['купить хлеб завтра', { title: 'купить хлеб', due: D('2026-10-06') }],
  ['зарядка по будням в 7:00', { title: 'зарядка', repeat: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR', due: D('2026-10-06', '07:00') }],
  ['оплатить интернет каждое 3 число напомни за день', { title: 'оплатить интернет', repeat: 'FREQ=MONTHLY;BYMONTHDAY=3', reminders: [{ offsetMin: 1440 }] }],
  ['напомни выпить воды каждые 2 часа', { kind: 'reminder', title: 'выпить воды', repeat: 'FREQ=HOURLY;INTERVAL=2' }],
  ['отчёт в среду напомни за час', { title: 'отчёт', due: D('2026-10-07'), reminders: [{ offsetMin: 60 }] }],
  ['уборка каждую субботу #personal', { title: 'уборка', repeat: 'FREQ=WEEKLY;BYDAY=SA', due: D('2026-10-10'), list: 'personal' }],
  ['созвон ежедневно в 9', { title: 'созвон', repeat: 'FREQ=DAILY', due: D('2026-10-06', '09:00') }],
  ['врач 12.11.2026 в 14:00', { title: 'врач', due: D('2026-11-12', '14:00') }],
  ['продлить визу 05.01', { title: 'продлить визу', due: D('2027-01-05') }],
  ['важное !urgent напомни в 18:00', { title: 'важное', priority: 'urgent' }],
  // немецкий
  ['Miete überweisen jeden 1. um 9 #money !high', { title: 'Miete überweisen', repeat: 'FREQ=MONTHLY;BYMONTHDAY=1', due: D('2026-11-01', '09:00'), list: 'money', priority: 'high' }],
  ['Arzt morgen um 14 Uhr', { title: 'Arzt', due: D('2026-10-06', '14:00') }],
  ['Müll rausbringen jeden Montag', { title: 'Müll rausbringen', repeat: 'FREQ=WEEKLY;BYDAY=MO', due: D('2026-10-05') }],
  ['Sport alle 2 Wochen', { title: 'Sport', repeat: 'FREQ=WEEKLY;INTERVAL=2' }],
  ['Steuer täglich erinnere 1 Tag vorher', { title: 'Steuer', repeat: 'FREQ=DAILY', reminders: [{ offsetMin: 1440 }] }],
  ['Bericht am Freitag', { title: 'Bericht', due: D('2026-10-09') }],
  ['Putzen werktags', { title: 'Putzen', repeat: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR' }],
  ['Termin 25.10. um 10', { title: 'Termin', due: D('2026-10-25', '10:00') }],
];

describe('quickAdd — таблица', () => {
  it.each(ROWS)('%s', (text, want) => {
    const r = q(text);
    for (const [k, v] of Object.entries(want)) expect(r[k as keyof Parsed], k).toEqual(v);
    expect(r.title.length).toBeGreaterThan(0);
  });
});

describe('quickAdd — правила', () => {
  it('«завтра» в 01:30 — день, который уже наступил по календарю', () => {
    const night = toInstant({ date: '2026-10-06', time: '01:30' }, TZ);
    expect(q('купить хлеб завтра', night).due).toEqual(D('2026-10-06'));
    expect(q('buy bread tomorrow 9:00', night).due).toEqual(D('2026-10-06', '09:00'));
  });
  it('«в 9» в 15:00 — завтра 09:00 с предупреждением', () => {
    const afternoon = toInstant({ date: '2026-10-05', time: '15:00' }, TZ);
    const r = q('позвонить в 9', afternoon);
    expect(r.due).toEqual(D('2026-10-06', '09:00'));
    expect(r.warnings.join()).toMatch(/passed today/);
  });
  it('spans указывают на куски строки, тап по чипу возвращает кусок в заголовок', () => {
    const text = 'позвонить в Techniker завтра 10:00 !high #admin';
    const r = q(text);
    for (const s of r.spans) expect(text.slice(s.start, s.end)).toBe(s.text);
    expect(r.spans.map((s) => s.kind).sort()).toEqual(['date', 'list', 'priority']);
    const pr = r.spans.find((s) => s.kind === 'priority')!;
    const back = quickAdd(text, NOW, TZ, [pr.start]);
    expect(back.priority).toBe('normal');
    expect(back.title).toContain('!high');
  });
  it('пустой заголовок — пустая строка (API отвечает «Add a title»)', () => {
    expect(q('tomorrow 10:00 #admin').title).toBe('');
  });
  it('неразобранные слова-даты — предупреждение для кнопки «Ask Life»', () => {
    expect(q('встреча следующим летом где-то').warnings.join()).toMatch(/look like a date/);
  });
  it('часовой повтор у задачи — предупреждение', () => {
    expect(q('task every 2 hours').kind).toBe('reminder');
  });
  it('repeatText — человеческий текст', () => {
    expect(q('pay every month on 3rd').repeatText).toBe('Every month on the 3rd');
  });
});

// Режим event (5.3): диапазоны времени и дат; без конца — длительность по умолчанию (end: null).
const EVENTS: [string, string, { date: string; time: string | null }, { date: string; time: string | null } | null][] = [
  // английский
  ['meeting fri 15-16', 'meeting', D('2026-10-09', '15:00'), D('2026-10-09', '16:00')],
  ['lunch tomorrow 12:30-13:30', 'lunch', D('2026-10-06', '12:30'), D('2026-10-06', '13:30')],
  ['call friday 3pm-4pm', 'call', D('2026-10-09', '15:00'), D('2026-10-09', '16:00')],
  ['standup tomorrow 9:00', 'standup', D('2026-10-06', '09:00'), null],
  ['party sat 22:00-01:00', 'party', D('2026-10-10', '22:00'), D('2026-10-11', '01:00')],
  ['conference 20.10-22.10', 'conference', D('2026-10-20'), D('2026-10-22')],
  // немецкий
  ['Zahnarzt Do 10:30-11:15', 'Zahnarzt', D('2026-10-08', '10:30'), D('2026-10-08', '11:15')],
  ['Kino Sa 20 Uhr', 'Kino', D('2026-10-10', '20:00'), null],
  ['Urlaub 28.12–03.01', 'Urlaub', D('2026-12-28'), D('2027-01-03')],
  ['Termin morgen 14:00-15:30', 'Termin', D('2026-10-06', '14:00'), D('2026-10-06', '15:30')],
  ['Training Donnerstag 18:00-19:30', 'Training', D('2026-10-08', '18:00'), D('2026-10-08', '19:30')],
  // русский
  ['встреча с Аней пт 15–16', 'встреча с Аней', D('2026-10-09', '15:00'), D('2026-10-09', '16:00')],
  ['обед завтра с 13 до 14', 'обед', D('2026-10-06', '13:00'), D('2026-10-06', '14:00')],
  ['trip 12.11–15.11', 'trip', D('2026-11-12'), D('2026-11-15')],
  ['созвон в пятницу 15:00-16:00', 'созвон', D('2026-10-09', '15:00'), D('2026-10-09', '16:00')],
  ['день рождения Ани 14.10', 'день рождения Ани', D('2026-10-14'), null],
];

describe('быстрый ввод: события (5.3)', () => {
  it.each(EVENTS)('%s', (text, title, due, end) => {
    const p = quickAdd(text, NOW, TZ, [], 'event');
    expect({ title: p.title, due: p.due, end: p.end, kind: p.kind }).toEqual({ title, due, end, kind: 'task' });
  });
  it('«напомни за 30 минут» у события — напоминание, а не отдельное напоминание; часовой повтор — предупреждение', () => {
    expect(quickAdd('напомни за 30 минут Zahnarzt Do 10:30-11:15', NOW, TZ, [], 'event')).toMatchObject({ kind: 'task', reminders: [{ offsetMin: 30 }] });
    expect(quickAdd('water every 2 hours', NOW, TZ, [], 'event').warnings).toContain('Events repeat daily or less often');
  });
  it('в режиме todo конец не считается', () => {
    expect(q('Zahnarzt Do 10:30-11:15').end).toBeNull();
  });
});
