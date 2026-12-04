// Демо-режим (шаг 4.7, только dev): ?demo=<scene> — выдуманные данные вместо оркестратора, время стоит на месте
// и идёт только по __demo.advance(ms) (детерминированные кадры для test:ui и GIF). В прод-бандл не попадает:
// main.tsx импортирует этот модуль под import.meta.env.DEV, budget.mjs ищет маркер ниже в собранном JS.
import type { AgentView, Delta, EngineView, Machine, Task } from '../api.ts';
import { markOverlaps, type Approval, type CalItem } from '@kityz/core';
import { wake } from '../cats/clock.ts';

export const DEMO_MARKER = '__KITYZ_DEMO_SCENES__';
const T0 = Date.parse('2026-05-12T10:00:00.000Z');
let offset = 0;
const now = () => T0 + offset;
const iso = (ms = 0) => new Date(now() + ms).toISOString();

// ---------------- время ----------------
const RealDate = Date;
class DemoDate extends RealDate {
  constructor(...a: ConstructorParameters<typeof Date> | []) {
    if (a.length) super(...(a as ConstructorParameters<typeof Date>));
    else super(now());
  }
  static override now = now;
}
(globalThis as { Date: DateConstructor }).Date = DemoDate as unknown as DateConstructor;

// ---------------- данные (только выдуманные) ----------------
const ev = (event: AgentView['lastEvent'] extends infer E ? (E extends { event: infer X } ? X : never) : never, seq = 1) => ({ seq, at: iso(-20_000), event });
const agent = (p: Partial<AgentView> & Pick<AgentView, 'id' | 'name' | 'role'>): AgentView => ({
  state: 'idle',
  jobId: null,
  jobStatus: null,
  taskTitle: null,
  engine: null,
  lastEvent: null,
  status: null,
  wait: null,
  workdir: 'worktree',
  ...p,
});
const agents: AgentView[] = [
  agent({ id: 'lead', name: 'Lead', role: 'Team lead', state: 'working', jobId: 'j-felix', jobStatus: 'running', taskTitle: 'Plan the settings redesign', engine: 'claude', lastEvent: ev({ type: 'thinking' }), workdir: 'readonly' }),
  agent({ id: 'dev', name: 'Dev', role: 'Developer', state: 'working', jobId: 'j-kevin', jobStatus: 'running', taskTitle: 'Add dark mode toggle', engine: 'claude', lastEvent: ev({ type: 'editing', path: 'src/settings/Theme.tsx' }) }),
  agent({ id: 'design', name: 'Design', role: 'Designer and frontend developer' }),
  agent({ id: 'sec', name: 'Sec', role: 'Security reviewer', state: 'working', jobId: 'j-barsik', jobStatus: 'running', taskTitle: 'Audit the web login flow', engine: 'codex', lastEvent: ev({ type: 'reading', path: 'src/auth/session.ts' }), workdir: 'readonly' }),
  agent({ id: 'life', name: 'Life', role: 'Life manager', state: 'working', jobId: 'j-sweden', jobStatus: 'queued', taskTitle: 'Weekly plan', wait: { code: 'engine_exhausted', text: 'asleep: Codex until 12:14' } }),
];
const machines: Machine[] = [{ id: 'studio-pc', name: 'Studio PC', platform: 'win32', roots: ['C:\\code'], engines: ['claude', 'codex'], online: true, lastSeenAt: iso() }];
let engines: EngineView[] = [
  { engine: 'claude', state: 'ok', resetAt: null, reason: null, source: 'detector', updatedAt: iso(), slots: { main: { used: 1, total: 1 }, fast: { used: 0, total: 1 } } },
  { engine: 'codex', state: 'exhausted', resetAt: iso(2 * 3_600_000 + 14 * 60_000), reason: 'usage limit', source: 'detector', updatedAt: iso(), slots: { main: { used: 1, total: 1 }, fast: { used: 0, total: 1 } } },
] as EngineView[];
const task = (id: string, title: string, assignee: Task['assignee'], status: Task['status']): Task => ({
  id, title, assignee, status, details: '', kind: 'task', priority: 'normal', engine: null, parentId: null, target: { machineId: 'studio-pc', repoPath: 'C:\\code\\astral' },
  strong: false, strongReasons: null, dueAt: null, startAt: null, branch: null, currentEngine: null, engineSwitches: 0, continueFromJob: null, blockedReason: null,
  createdBy: 'me', createdInJob: null, autoRun: false, dependsOn: [], createdAt: iso(-86_400_000), updatedAt: iso(-3_600_000),
});
const tasks: Task[] = [
  task('t1', 'Add dark mode toggle', 'dev', 'in_progress'),
  task('t2', 'Plan the settings redesign', 'lead', 'in_progress'),
  task('t3', 'Audit the web login flow', 'sec', 'in_progress'),
  task('t4', 'Write onboarding copy', 'design', 'backlog'),
  task('t5', 'Fix flaky date picker test', 'dev', 'review'),
  task('t6', 'Buy cat food', 'me', 'backlog'),
  // Home (редизайн 2026-11): сделанное за ночь и разбор заметок из Dura
  { ...task('t7', 'Restore guide for the off-server backup', 'dev', 'done'), updatedAt: iso(-5 * 3_600_000) },
  { ...task('t8', 'Audit the orchestrator and the runner', 'sec', 'done'), updatedAt: iso(-7 * 3_600_000) },
  { ...task('t9', 'Triage 3 captured notes', 'life', 'done'), target: null, createdAt: iso(-2 * 3_600_000), updatedAt: iso(-90 * 60_000) },
  { ...task('t10', 'Triage 1 captured note', 'life', 'in_progress'), target: null, createdAt: iso(-10 * 60_000), updatedAt: iso(-8 * 60_000) },
];
const approval = (p: Partial<Approval>): Approval => ({
  id: 'a1', jobId: 'j-kevin', agent: 'dev', kind: 'permission', text: 'run `npm install zod`', details: null, options: null, execute: null, taskId: 't1',
  cls: 'gray', category: 'network', reason: 'Need zod for the settings schema', scope: null, status: 'pending', answer: null,
  createdAt: iso(-120_000), expiresAt: iso(600_000), answeredAt: null, parkedAt: null, detailsHash: 'demo', outcome: null, ...p,
});
let approvals: Approval[] = [];

// ---------------- сцены ----------------
type Step = [at: number, run: () => void];
const SCENES: Record<string, () => Step[]> = {
  crew: () => [[3_000, () => push({ type: 'job.event', data: { jobId: 'j-kevin', seq: 9, at: iso(), event: { type: 'engine_switched', from: 'claude', to: 'codex', reason: 'usage limit' } } })]],
  approve: () => {
    approvals = [approval({})];
    return [
      [4_000, () => push({ type: 'approval.updated', data: { ...approvals[0]!, status: 'approved', scope: 'once' } })],
      [4_500, () => (approvals = [approval({ id: 'a2', kind: 'approval', cls: 'A', category: 'push', execute: 'push_branch', text: 'push kityz/dark-mode', details: 'Branch kityz/dark-mode → origin, 3 commits' })])],
      [4_600, () => push({ type: 'approval.updated', data: approvals[0]! })],
    ];
  },
  celebrate: () => [
    // праздник ждёт свободного кота: Dev закончил сильную задачу и освободился (у него настоящий арт)
    [800, () => push({ type: 'agent.updated', data: { ...agents[1]!, state: 'idle', jobId: null, jobStatus: 'done', lastEvent: ev({ type: 'done', summary: 'Dark mode shipped' }, 9) } })],
    [1_000, () => push({ type: 'celebrate', data: { id: 'c1', agentId: 'dev', taskId: 't1', kind: 'role', reasons: ['Long haul: 52 min', 'Survived an engine switch'], createdAt: iso() } })],
    [6_000, () => {
      engines = engines.map((e) => ({ ...e, state: 'exhausted', resetAt: iso(2 * 3_600_000) }));
      push({ type: 'engine.updated', data: engines });
    }],
  ],
  drop: () => [],
  // Home: что ждёт владельца — разрешение (можно в строке), пуш класса A и вопрос (только в карточке)
  home: () => {
    approvals = [
      approval({ details: JSON.stringify({ tool: 'Bash', input: { command: 'npm install zod' } }) }),
      approval({ id: 'a2', agent: 'sec', kind: 'approval', cls: 'A', category: 'push', execute: 'push_branch', text: 'push kityz/audit-2026-11', details: 'Branch kityz/audit-2026-11 → origin, 2 commits', reason: '2 high findings fixed', taskId: 't8' }),
      approval({ id: 'a3', agent: 'lead', kind: 'question', category: null, text: 'Split the settings redesign into 3 or 4 tasks?', options: ['3 tasks', '4 tasks'], reason: null, taskId: 't2' }),
    ];
    return [];
  },
};
const scene = new URLSearchParams(location.search).get('demo') ?? 'crew';
const steps = (SCENES[scene] ?? SCENES.crew!)();

// ---------------- Today (5.2): выдуманные todo ----------------
const day = (n: number) => new Date(now() + n * 86_400_000).toISOString().slice(0, 10);
const todo = (id: string, title: string, due: { date: string; time: string | null } | null, extra: object = {}) => ({
  id, title, notes: '', status: 'backlog', priority: 'normal', due, dueAt: null, repeat: null, repeatText: null, repeatFrom: 'schedule', list: 'inbox',
  createdBy: 'me', completedAt: null, reminders: [], createdAt: iso(-86_400_000), updatedAt: iso(-3_600_000), ...extra,
});
const today = () => ({
  today: day(0),
  overdue: [todo('o1', 'Renew library card', { date: day(-2), time: null })],
  todayItems: [
    todo('d1', 'Call the insurance about the claim', { date: day(0), time: '10:00' }, { priority: 'high', list: 'admin', reminders: [{ id: 'r1', offsetMin: 30, dueAt: iso(), status: 'pending', urgent: false }] }),
    todo('d2', 'Water the plants', { date: day(0), time: null }, { repeat: 'FREQ=DAILY;INTERVAL=3', repeatText: 'Every 3 days', repeatFrom: 'completion' }),
    todo('d3', 'Pick a gift for Anna', { date: day(0), time: null }, { createdBy: 'life', list: 'personal' }),
  ],
  tomorrow: [todo('t1', 'Pay internet', { date: day(1), time: null }, { repeat: 'FREQ=MONTHLY;BYMONTHDAY=3', repeatText: 'Every month on the 3rd', list: 'money' })],
  upcoming: [todo('u1', 'Dentist', { date: day(4), time: '09:30' })],
  nodate: [todo('n1', 'Fix the bike light', null, { priority: 'low' })],
  done: [{ ...todo('x1', 'Morning stretch', { date: day(0), time: '08:00' }, { repeat: 'FREQ=DAILY', repeatText: 'Every day' }), occurrenceDate: day(0), completedAt: iso(-7_200_000) }],
  reminders: [{ id: 'rem1', text: 'Drink water', dueAt: iso(3_600_000), repeat: 'FREQ=HOURLY;INTERVAL=2' }],
});
const parsePreview = (text: string) => ({
  kind: 'task', title: text.replace(/\s+(tomorrow|!high|#\w+).*/i, ''), due: /tomorrow/i.test(text) ? { date: day(1), time: '10:00' } : null, repeat: null, repeatText: null, repeatFrom: 'schedule',
  list: /#(\w+)/.exec(text)?.[1] ?? null, priority: /!high/.test(text) ? 'high' : 'normal', reminders: [], spans: [], warnings: [],
});

// ---------------- Календарь (5.3): пары (штриховка), Google (контур), мои (заливка), прозрачное, todo ----------------
const nextDay = (d: string) => new Date(Date.parse(`${d}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
const cal = (id: string, title: string, date: string, s: string, e: string, kind: CalItem['sourceKind'], extra: Partial<CalItem> = {}): CalItem => ({
  id, kind: 'event', source: kind === 'mine' ? 'mine' : kind === 'uni' ? 'klu' : 'google', sourceKind: kind, sourceName: kind === 'uni' ? 'KLU' : kind === 'mine' ? 'Mine' : 'Google',
  title, location: null, description: null, start: `${date}T${s}:00.000Z`, end: `${date}T${e}:00.000Z`, allDay: false, startDate: date, endDate: date, startTime: s, endTime: e, busy: true, ...extra,
});
function calendar(from: string, to: string) {
  const items: CalItem[] = [];
  for (let d = from; d <= to; d = nextDay(d)) {
    const wd = new Date(`${d}T12:00:00Z`).getUTCDay();
    if (wd >= 1 && wd <= 5) items.push(cal(`l-${d}`, wd % 2 ? 'Mathematik' : 'Software Engineering', d, '10:00', '11:30', 'uni', { location: 'Lecture hall A' }));
    if (wd === 2 || wd === 4) items.push(cal(`g-${d}`, 'Team sync', d, '11:00', '12:00', 'personal'));
    if (wd === 3) items.push(cal(`o-${d}`, 'Office hours', d, '13:00', '17:00', 'uni', { busy: false }));
  }
  if (from <= day(0) && day(0) <= to) {
    items.push(cal('m-dentist', 'Dentist', day(0), '15:00', '15:45', 'mine', { location: 'Main street 1', eventId: 'e1', occurrenceDate: day(0), createdBy: 'me' }));
    items.push({ ...cal('todo:d1', 'Call the insurance about the claim', day(0), '13:00', '13:30', 'todo'), kind: 'todo', source: 'todo', busy: false, todoId: 'd1', endTime: null });
  }
  if (from <= day(2) && day(2) <= to) items.push(cal('m-bday', "Anna's birthday", day(2), '00:00', '00:00', 'mine', { allDay: true, startTime: null, endTime: null, end: `${day(3)}T00:00:00.000Z`, eventId: 'e2', occurrenceDate: day(2), createdBy: 'life' }));
  items.sort((a, b) => a.start.localeCompare(b.start));
  return {
    from, to, tz: 'UTC', items: markOverlaps(items), workHours: { from: '07:00', to: '23:00' },
    sources: [{ id: 'mine', name: 'Mine', kind: 'mine' }, { id: 'klu', name: 'KLU', kind: 'uni' }, { id: 'google', name: 'Google', kind: 'personal' }, { id: 'todo', name: 'Todo', kind: 'todo' }],
  };
}
const calSources = () => [
  { id: 'klu', name: 'KLU', kind: 'uni', urlHint: 'portal.uni.example/…7f3a', agentVisibility: 'full', defaultReminderMin: 15, enabled: true, lastOkAt: iso(-600_000), lastError: null, errorCount: 0, events: 214, rangeFrom: day(-30), rangeTo: day(180), warning: null },
  { id: 'google', name: 'Google', kind: 'personal', urlHint: 'calendar.google.com/…a1b2', agentVisibility: 'busy', defaultReminderMin: null, enabled: true, lastOkAt: iso(-900_000), lastError: null, errorCount: 0, events: 38, rangeFrom: day(-28), rangeTo: day(150), warning: null },
];

// ---------------- заметки (5.4) ----------------
const ROADMAP = `---
type: project
area: career
tags:
  - kityz
  - side/project
created: 2026-09-12
---

# Roadmap

The cats app grows one step at a time. See [[Weekly plan]] and [[Budget|the money rules]].

> [!goal] This month
> Ship notes that feel like ==Notion== but stay plain markdown.

## Next

- [x] Vault core with zones
- [ ] Notes editor on the phone
- [ ] Morning brief from the daily note ^brief

| Step | Status |
|---|---|
| Vault | done |
| Notes | in progress |

%% private aside %% Links to [[Ideas not written yet]] stay dashed.
`;
const vaultNotes: Record<string, string> = {
  'Career/Projects/Kityz roadmap.md': ROADMAP,
  'Inbox/Weekly plan.md': `---\ntype: atomic\narea: inbox\ncreated: ${day(-2)}\n---\n\n# Weekly plan\n\n- [ ] Call the landlord\n- [x] Pay the bill\n\nBack to [[Kityz roadmap]].\n`,
  'Money/Budget.md': `---\ntype: reference\narea: money\naliases: [Budget rules]\n---\n\n# Budget\n\nFood cap: 350 per month.\n`,
  [`Journal/${day(0)}.md`]: `---\ntype: daily\narea: journal\ncreated: ${day(0)}\n---\n\n# ${day(0)}\n\n## Plan\n- [ ] Review the roadmap\n`,
};
const vaultDirs: Record<string, string[]> = { '': ['Career', 'Inbox', 'Journal', 'Money', '_System', 'Archive'], Career: ['Projects'] };
const hashOf = (t: string) => [...t].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7).toString(16).padStart(8, '0').repeat(8);
function vault(method: string, p: string, q: URLSearchParams, body: Record<string, unknown> | undefined): Response | null {
  const file = (path: string) => (vaultNotes[path] === undefined ? json({ error: 'note not found' }, 404) : json({ path, zone: 'shared', mtime: iso(), size: vaultNotes[path]!.length, binary: false, hash: hashOf(vaultNotes[path]!), content: vaultNotes[path], frontmatter: null }));
  if (p === '/vault/config') return json({ vaultName: 'demo', newFolder: 'Inbox', attachments: '_System/Attachments', templates: '_System/Templates', daily: { folder: 'Journal', format: 'YYYY-MM-DD', template: '_System/Templates/Daily Note' }, values: { type: ['atomic', 'daily', 'project', 'reference'], area: ['career', 'inbox', 'journal', 'money'] }, maxWriteKb: 512 });
  if (p === '/vault/names') return json(Object.keys(vaultNotes).map((path) => ({ path, aliases: path.startsWith('Money/') ? ['Budget rules'] : [], mtime: iso() })));
  if (p === '/vault/recent') return json(Object.keys(vaultNotes).map((path, i) => ({ path, mtime: iso(-i * 3_600_000) })));
  if (p === '/vault/tree') {
    const dir = q.get('dir') ?? '';
    const dirs = (vaultDirs[dir] ?? []).map((name) => ({ name, path: dir ? `${dir}/${name}` : name, type: 'dir', size: 0, mtime: iso(), zone: 'shared' }));
    const files = Object.keys(vaultNotes).filter((f) => f.slice(0, f.lastIndexOf('/')) === dir).map((path) => ({ name: path.split('/').pop(), path, type: 'file', size: 1, mtime: iso(), zone: 'shared' }));
    return json([...dirs, ...files]);
  }
  if (p === '/vault/file' && method === 'GET') return file(q.get('path') ?? '');
  if (p === '/vault/file') {
    const path = String(body?.path);
    vaultNotes[path] = String(body?.content ?? '');
    return json({ path, hash: hashOf(vaultNotes[path]!) }, method === 'POST' ? 201 : 200);
  }
  if (p === '/vault/links') {
    const path = q.get('path') ?? '';
    const backlinks = path.endsWith('Kityz roadmap.md') ? [{ from: 'Inbox/Weekly plan.md', toName: 'Kityz roadmap', heading: null, block: null, embed: false, line: 9, context: 'Back to [[Kityz roadmap]].' }] : [];
    const outgoing = path.endsWith('Kityz roadmap.md')
      ? [
          { from: path, toName: 'Weekly plan', heading: null, block: null, embed: false, line: 11, context: '', path: 'Inbox/Weekly plan.md' },
          { from: path, toName: 'Budget', heading: null, block: null, embed: false, line: 11, context: '', path: 'Money/Budget.md' },
          { from: path, toName: 'Ideas not written yet', heading: null, block: null, embed: false, line: 28, context: '', path: null },
        ]
      : [];
    return json({ backlinks, outgoing });
  }
  if (p === '/vault/search') {
    const s = (q.get('q') ?? '').toLowerCase();
    return json(Object.entries(vaultNotes).filter(([, t]) => t.toLowerCase().includes(s)).map(([path, t]) => ({ path, title: path.split('/').pop()!.replace(/\.md$/, ''), zone: 'shared', snippet: t.split('\n').find((l) => l.toLowerCase().includes(s)) ?? '' })));
  }
  if (p === '/vault/templates') return json([{ path: '_System/Templates/Daily Note.md', name: 'Daily Note' }, { path: '_System/Templates/Weekly Review.md', name: 'Weekly Review' }]);
  if (p === '/vault/template') return json({ text: '# Plan\n- [ ] \n' });
  if (p === '/vault/daily') return json({ path: `Journal/${day(0)}.md`, hash: 'a'.repeat(64), created: false });
  if (p === '/vault/new') {
    const path = `Inbox/${String(body?.title ?? 'Untitled')}.md`;
    vaultNotes[path] ??= `---\ntype: atomic\narea: inbox\ncreated: ${day(0)}\n---\n`;
    return json({ path, hash: hashOf(vaultNotes[path]!) }, 201);
  }
  if (p === '/vault/rename') return json(body?.dryRun ? { links: 1, notes: 1, files: [] } : { path: String(body?.to), hash: 'a'.repeat(64), updated: [], failed: [] });
  return null;
}

// ---------------- бриф (5.5) ----------------
const demoBrief = (date: string) => ({
  date,
  kind: 'morning',
  intro: 'Good morning. Two lectures today, the first at 10:00. Rain from 14:00, so take an umbrella. Dev finished the login fix overnight.',
  introSource: 'model',
  createdAt: iso(-600_000),
  pushedAt: iso(-300_000),
  journalStatus: 'written',
  textMd: '# Morning brief',
  data: {
    kind: 'morning',
    date,
    weather: { ok: true, data: { place: 'Berlin', today: { min: 9, max: 14, feelsMin: 7, feelsMax: 12, word: 'rain', rain: ['14:00–17:00'], wind: null, sunrise: '07:31', sunset: '18:41' }, tomorrow: { min: 7, max: 12, word: 'partly cloudy' } } },
    schedule: { ok: true, data: { events: [
      { title: 'Mathematics II', start: '10:00', end: '11:30', allDay: false, sourceKind: 'uni', visibility: 'full', location: null, description: null },
      { title: 'Databases', start: '12:15', end: '13:45', allDay: false, sourceKind: 'uni', visibility: 'full', location: null, description: null },
      { title: 'Dentist', start: '17:00', end: '17:30', allDay: false, sourceKind: 'mine', visibility: 'full', location: null, description: null },
    ], free: [{ start: '14:00', end: '17:00' }] } },
    todos: { ok: true, data: { overdue: [{ id: 'o1', title: 'Send the rent receipt', date: day(-1), time: null, priority: 'high' }], today: [{ id: 'd1', title: 'Buy groceries', date, time: '18:30', priority: 'normal' }], urgent: 0 } },
    reminders: { ok: true, data: [{ text: 'Take vitamins', time: '09:00' }] },
    deadlines: { ok: true, data: [{ title: 'Tax form', date: day(3), priority: 'high', source: 'todo' }, { title: 'Widerspruch gegen Bescheid 2025', date: day(5), priority: 'high', source: 'Legal' }] },
    overnight: { ok: true, data: { done: [{ agent: 'Dev', title: 'Fix login redirect', jobId: 'j1' }], failed: [], strong: [{ agent: 'Dev', title: 'Fix login redirect' }], approvals: [{ id: 'a1', agent: 'Stuart', text: 'Push the design branch?' }], findings: [], vaultConflicts: [] } },
    system: { ok: true, data: { engines: [{ engine: 'claude', state: 'ok', resetAt: null }, { engine: 'codex', state: 'ok', resetAt: null }], runnersOnline: ['home-pc'], runnersOffline: [], calendarErrors: [] } },
    money: { line: 'This week: 96,40 € / 150,00 € · Restaurants & coffee 28,50 € / 30,00 €', digest: 'Money: on track.' },
  },
});

// ---------------- Money и сроки (5.6, 5.7): выдуманные суммы ----------------
const cat = (id: string, label: string, space: string, weeklyLimitCents: number | null, sort: number) => ({ id, label, space, weeklyLimitCents, monthlyCapCents: null, keywords: [], sort });
const moneyCats = [cat('groceries', 'Groceries', 'weekly', 8000, 1), cat('restaurants_coffee', 'Restaurants & coffee', 'weekly', 3000, 2), cat('transport_extra', 'Transport extra', 'weekly', 2000, 3), cat('misc_small', 'Health, household & small', 'weekly', 2000, 4), cat('bills', 'Bills', 'bills', null, 5), cat('other', 'Other', 'weekly', null, 9)];
const moneyWeek = { from: day(-3), to: day(3), daysLeft: 3, spent: 9640, limit: 15000, categories: [
  { id: 'groceries', label: 'Groceries', spent: 5240, limit: 8000 }, { id: 'restaurants_coffee', label: 'Restaurants & coffee', spent: 2850, limit: 3000 },
  { id: 'transport_extra', label: 'Transport extra', spent: 780, limit: 2000 }, { id: 'misc_small', label: 'Health, household & small', spent: 770, limit: 2000 },
] };
const entry = (id: string, date: string, cents: number, merchant: string, category: string, tag: string | null, extra: Record<string, unknown> = {}) => ({
  id, date, amountCents: cents, currency: 'EUR', amountEurCents: cents, fx: false, direction: 'out', merchant, category, tag, space: category === 'bills' ? 'bills' : 'weekly', payment: 'card',
  source: 'manual', documentId: null, csvRowHash: null, importId: null, note: null, flags: [], status: 'accepted', createdBy: 'me', createdAt: iso(), decidedAt: iso(), linkedEntryId: null, ...extra,
});
const moneyDrafts = [entry('m-d1', day(0), 2340, 'REWE', 'groceries', 'solo', { status: 'draft', source: 'receipt', createdBy: 'acc' })];
const moneyEntries = [entry('m1', day(0), 450, 'Coffee', 'restaurants_coffee', 'friends'), entry('m2', day(-1), 1290, 'Lidl', 'groceries', null), entry('m3', day(-2), 780, 'Bolt', 'transport_extra', null), entry('m4', day(-2), 2400, 'Pizza', 'restaurants_coffee', 'girlfriend')];
const deadlines = [{
  id: 'dl-demo', documentId: 'doc-demo', notePath: 'Home & Admin/Legal/2026-10-12 Finanzamt – Bescheid 2025.md', agentId: 'legal', jobId: null, title: 'Widerspruch gegen Einkommensteuerbescheid 2025', kind: 'appeal',
  anchor: { date: day(-30), what: 'Bescheid datiert' }, rule: { direction: 'after', amount: 1, unit: 'months' }, roll: 'forward', daveDate: day(5), calcDate: day(5), safeDate: day(5),
  explanation: ['Bescheid date + 1 month', 'a working day → no shift'], quote: 'Der Einspruch ist innerhalb eines Monats nach Bekanntgabe einzulegen.', page: 2, confidence: 'high', note: null, flags: [],
  status: 'pending', decidedDate: null, comment: null, todoId: null, eventId: null, createdAt: iso(), decidedAt: null, hash: 'demo', documentName: 'Bescheid 2025.pdf',
}];
/** Срок Legal и карточка Acc — только в своих сценах, чтобы не заслонять другие. */
const lifeCards = () => scene === 'dave' || scene === 'money';
function money(method: string, p: string, path: string): Response | null {
  if (p === '/money/week') return json(moneyWeek);
  if (p === '/money/settings') return json({ weekStart: 1, ownNames: [], categories: moneyCats });
  if (p === '/money/entries') return json(path.includes('status=draft') ? (lifeCards() ? moneyDrafts : []) : moneyEntries);
  if (p === '/money/parse') return json({ money: null });
  if (p === '/deadlines') return json(lifeCards() ? deadlines : []);
  if (/^\/deadlines\/[^/]+\/decide$/.test(p)) return json({ ...deadlines[0], status: 'accepted', noteError: null });
  if (p.startsWith('/money/entries/')) return json({ ...moneyDrafts[0], status: method === 'POST' ? 'accepted' : 'draft' });
  return null;
}
const demoChats = [{ id: 'economics', name: 'Economics' }, { id: 'maths', name: 'Maths' }, { id: 'deutsch', name: 'Deutsch' }];
const briefSettings = { weekday: '07:30', weekend: '09:00', lang: 'en', location: { name: 'Berlin', lat: 52.52, lon: 13.4 }, templateOnly: false, pauseUntil: null, weeklyTime: '18:00' };

// ---------------- REST ----------------
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
function route(method: string, path: string, body: unknown): Response {
  const p = path.replace(/^\/api/, '').split('?')[0]!;
  if (p.startsWith('/vault/')) {
    const r = vault(method, p, new URLSearchParams(path.split('?')[1]), body as Record<string, unknown> | undefined);
    if (r) return r;
  }
  const m = money(method, p, path);
  if (m) return m;
  if (p === '/brief/settings') return json(briefSettings);
  if (p === '/briefs' && method === 'POST') return json(demoBrief(day(0)));
  if (p === '/briefs') return json([demoBrief(day(0)), demoBrief(day(-1))]);
  if (p.startsWith('/briefs/')) return json(demoBrief(p.split('/')[2]!));
  if (p === '/ui/ticket') return json({ ticket: 'demo' });
  if (p === '/agents') return json(agents);
  if (p === '/machines') return json(machines);
  if (p === '/engines') return json(engines);
  if (p === '/tasks') return json(tasks);
  if (/^\/tasks\/[^/]+\/jobs$/.test(p)) return json(p.split('/')[2] === 't1' ? [demoJob('j-kevin')] : []);
  if (/^\/tasks\/[^/]+\/(approvals|findings|messages)$/.test(p)) return json([]);
  if (/^\/tasks\/[^/]+\/handoff$/.test(p)) return json({ version: 0, text: null });
  if (p.startsWith('/tasks/')) return json(tasks.find((t) => t.id === p.split('/')[2]) ?? tasks[0]);
  if (p === '/approvals') return json(path.includes('pending') ? approvals.filter((a) => a.status === 'pending') : approvals);
  if (/^\/approvals\/[^/]+\/answer$/.test(p)) {
    const a = approvals.find((x) => x.id === p.split('/')[2]);
    if (a) setTimeout(() => push({ type: 'approval.updated', data: { ...a, status: 'approved' } }), 300);
    return json({ ...a, status: 'approved' });
  }
  if (p === '/memory/summary') return json({ scopes: [{ scope: 'team', name: 'Team', active: 3, pending: 0 }, { scope: 'agent:dev', name: 'Dev', active: 2, pending: 0 }], notices: [], pending: [], reviews: [], warnings: [] });
  if (p === '/control') return json({ paused: false });
  if (p === '/settings') return json({ quietHours: null, tz: 'UTC' });
  if (p === '/settings/notifications') return json({ quietHours: '23:00-08:00', weekendQuietUntil: '10:00', defaultReminderTime: '09:00', tz: 'Europe/Berlin' });
  if (p === '/todos/sections') return json(method === 'PUT' ? (demoSections = body as typeof demoSections) : demoSections);
  if (p === '/todos') return json(today());
  if (p === '/todos/parse') return json(parsePreview(String((body as { text?: string } | undefined)?.text ?? '')));
  if (p === '/calendar/range') {
    const q = new URLSearchParams(path.split('?')[1]);
    return json(calendar(q.get('from') ?? day(0), q.get('to') ?? day(0)));
  }
  if (p === '/calendar/sources') return json(calSources());
  if (/^\/machines\/[^/]+\/skills$/.test(p)) return json(demoSkills);
  if (p === '/version') return json({ version: 'demo', commit: 'dev' });
  if (p === '/push/key') return json({ publicKey: null });
  if (p === '/janitor') return json({ confirmed: true, lastRun: null, plan: { workspaces: [], branches: [], logs: { jobs: 0 } }, log: [] });
  if (p === '/attachments/send') {
    const ids = (body as { ids?: string[] } | undefined)?.ids ?? [];
    setTimeout(() => ids.forEach((id) => push({ type: 'attachment.updated', data: { id, agentId: 'dev', name: id.slice(2), status: 'delivered', taskId: 't7' } })), 900);
    return json({ taskId: 't7', attachments: [] });
  }
  if (/^\/jobs\/[^/]+$/.test(p)) return json(demoJob(p.split('/')[2]!));
  if (/^\/agents\/[^/]+\/chats$/.test(p)) {
    if (method === 'POST') demoChats.push({ id: String((body as { name?: string }).name ?? 'chat').toLowerCase(), name: String((body as { name?: string }).name ?? 'Chat') });
    return json(method === 'POST' ? demoChats.at(-1) : demoChats);
  }
  if (p === '/chats/summary') return json(agents.map((a) => ({ agent: a.id, unread: a.id === 'lead' ? 2 : 0, chats: a.id === 'dev' ? demoChats.map((c, i) => ({ ...c, unread: i === 1 ? 3 : 0 })) : [] })));
  if (p === '/integrations') return json([{ id: 'weather', name: 'Weather', description: 'Now, the next hours and tomorrow for your city (Open-Meteo, no account).', auth: 'none', keyLabel: null, enabled: true, hasKey: false, missing: null }]);
  if (p === '/integrations/weather/widget')
    return json({ ok: true, at: iso(), data: { place: 'Berlin', now: { temp: 7, feels: 4, word: 'partly cloudy' }, today: { min: 3, max: 9, feelsMin: 1, feelsMax: 7, word: 'rain', rain: ['15:00–17:00'], wind: null, sunrise: '07:40', sunset: '16:10' }, tomorrow: { min: 2, max: 8, word: 'cloudy' }, hours: ['13', '14', '15', '16', '17', '18', '19', '20'].map((h, k) => ({ time: `${h}:00`, temp: 8 - Math.floor(k / 2), rain: [10, 30, 70, 65, 20, 10, 0, 0][k]!, word: 'cloudy' })) } });
  if (p === '/home-layout') return json(method === 'PUT' ? body : null);
  if (p === '/learn/waiting') return json({ due: 9, fresh: 5, total: 14 });
  if (p === '/learn/today')
    return json({ due: 9, fresh: 5, decks: [{ deck: 'Deutsch', total: 120, fresh: 18, lang: 'de-DE' }, { deck: 'English', total: 64, fresh: 6, lang: 'en-GB' }, { deck: 'Economics', total: 42, fresh: 12, lang: null }], cards: [{ id: 'c-1', deck: 'Deutsch', kind: 'cloze', front: 'Ich habe [...] gehabt.', back: 'Ich habe keine Zeit gehabt.', fresh: false, lang: 'de-DE', next: [60_000, 600_000, 86_400_000 * 3, 86_400_000 * 8] }] });
  if (p === '/learn/week')
    return json({ answers: 86, days: 5, recall: 84, decks: [{ deck: 'Deutsch', fresh: 21, reviews: 38, recall: 82, mature: 34 }, { deck: 'Economics', fresh: 12, reviews: 15, recall: 87, mature: 6 }], hardest: [{ front: 'den Zug verpassen', deck: 'Deutsch', n: 3 }, { front: 'Preiselastizität', deck: 'Economics', n: 2 }] });
  if (p === '/agents/dev/messages') return json(path.includes('chat=') ? devChat.slice(0, 2) : devChat);
  if (p === '/team/messages') return json(teamChat);
  if (/\/messages/.test(p)) return json([]);
  return json(method === 'GET' ? [] : { ok: true, body });
}

// чат с Dev и канал команды: несколько реплик, чтобы были видны пузыри и подписи
const msg = (id: string, thread: string, author: string, text: string, ago: number, recipient: string | null = null) => ({ id, thread, author, text, taskId: null, recipient, createdAt: iso(-ago * 60_000) });
const devChat = [
  msg('m1', 'dev', 'me', 'Can you add a dark mode toggle to Settings? Light, Auto and Dark, Auto by default.', 42),
  msg('m2', 'dev', 'dev', 'On it. I will keep the choice in localStorage and follow prefers-color-scheme in Auto. Tests go next to the Settings tests.', 41),
  msg('m3', 'dev', 'me', 'Good. No new dependencies please.', 40),
  msg('m4', 'dev', 'dev', 'None needed. The toggle stores the choice and follows the system in Auto. Running the tests now.', 3),
];
const teamChat = [
  msg('tm1', 'team', 'lead', 'Dev, the settings redesign plan needs the theme toggle first. Ping me when it is in review.', 30, 'dev'),
  msg('tm2', 'team', 'dev', 'Will do. Tests are running.', 28, 'lead'),
  msg('tm3', 'team', 'sec', 'Reading the session code for the login audit. Nothing blocking so far.', 12),
];
// экран запуска (Job): Dev правит переключатель тёмной темы
const demoJob = (id: string) => ({
  id, taskId: 't1', engine: 'claude', machineId: 'studio-pc', status: 'running', lane: 'main', wantEngine: null, wait: null, note: null, sessionId: null,
  summary: null, error: null, kind: 'run', prevJobId: null, checkpoint: null, resetAt: null, binaries: null,
  createdAt: iso(-25 * 60_000), startedAt: iso(-24 * 60_000), finishedAt: null,
  events: [
    ev({ type: 'thinking' }, 1),
    ev({ type: 'reading', path: 'src/settings/Settings.tsx' }, 2),
    ev({ type: 'editing', path: 'src/settings/Theme.tsx' }, 3),
    ev({ type: 'running', command: 'npm test -- theme' }, 4),
    ev({ type: 'message', text: 'The toggle stores the choice and follows the system in Auto.' }, 5),
  ],
});
// библиотека навыков машины в демо
const demoSkills = {
  skills: [
    { name: 'frontend-design', description: 'Distinctive, intentional visual design for new UI.', engine: 'claude', source: 'personal' },
    { name: 'graphify', description: 'Any input to a knowledge graph with query and path tools.', engine: 'claude', source: 'personal' },
    { name: 'humanizer', description: 'Remove signs of AI-generated writing from text.', engine: 'codex', source: 'personal' },
    { name: 'deploy', description: 'Deploy the current project to Vercel.', engine: 'claude', source: 'plugin vercel' },
  ],
  host: { user: 'crew', claude: '/home/crew/.local/bin/claude' },
  plugins: [{ id: 'vercel@claude-plugins-official', name: 'vercel', marketplace: 'claude-plugins-official', version: '0.50.0', description: 'Vercel deployments, env and functions.', enabled: true, skills: ['deploy'] }],
  marketplaces: [
    {
      name: 'claude-plugins-official',
      plugins: [
        { name: 'vercel', description: 'Vercel deployments, env and functions.', category: 'deployment' },
        { name: 'figma', description: 'Read Figma designs and turn them into code.', category: 'design' },
        { name: 'linear', description: 'Issues and projects from Linear.', category: 'productivity' },
      ],
    },
  ],
};
// секции задач в демо — в памяти вкладки
let demoSections = [{ id: 'admin', name: 'Admin' }, { id: 'personal', name: 'Home' }, { id: 'money', name: 'Money' }];
const realFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const path = url.replace(location.origin, '');
  if (!path.startsWith('/api/')) return realFetch(input, init);
  return route(init?.method ?? 'GET', path, init?.body ? JSON.parse(String(init.body)) : undefined);
};

// загрузка файла (XHR с прогрессом) — черновик без сервера
class DemoXHR extends EventTarget {
  status = 0;
  responseText = '';
  upload = new EventTarget() as XMLHttpRequestUpload;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private name = 'file';
  open() {}
  setRequestHeader(k: string, v: string) {
    if (k === 'x-filename') this.name = decodeURIComponent(v);
  }
  send(file: Blob) {
    let p = 0;
    const tick = () => {
      p = Math.min(1, p + 0.25);
      (this.upload as unknown as { onprogress?: (e: { lengthComputable: boolean; loaded: number; total: number }) => void }).onprogress?.({ lengthComputable: true, loaded: p * file.size, total: file.size });
      if (p < 1) return void setTimeout(tick, 200);
      this.status = 201;
      this.responseText = JSON.stringify({ id: `f-${this.name}`, agentId: 'dev', name: this.name, origName: this.name, size: file.size, mime: file.type || 'application/pdf', status: 'draft', taskId: null });
      this.onload?.();
    };
    setTimeout(tick, 200);
  }
}
(window as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = DemoXHR;

// ---------------- живые обновления ----------------
const sockets = new Set<{ onmessage: ((e: { data: string }) => void) | null }>();
function push(d: Delta) {
  for (const s of sockets) s.onmessage?.({ data: JSON.stringify(d) });
}
class DemoSocket {
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  readyState = 1;
  constructor() {
    sockets.add(this);
    setTimeout(() => this.onopen?.(), 0);
  }
  send() {}
  close() {}
}
(window as unknown as { WebSocket: unknown }).WebSocket = DemoSocket;

// ---------------- управление из Playwright ----------------
let done = 0;
const api = {
  scene,
  /** Сдвинуть демо-время; шаги сцены, чьё время пришло, выполняются по порядку. */
  advance(ms: number) {
    offset += ms;
    while (done < steps.length && steps[done]![0] <= offset) steps[done++]![1]();
    wake(); // часы котов могли уснуть до следующего кадра — время сдвинулось
  },
  push,
};
(window as unknown as { __demo: typeof api }).__demo = api;
try {
  localStorage.setItem('kityz.appToken', 'demo');
  localStorage.setItem('kityz.soundHint', '1');
} catch {}
