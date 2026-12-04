// Life → Tasks: дашборд как в Todoist — фильтры, доска или список, группировка по дате / списку / приоритету,
// перенос карточек между колонками (dnd.ts) меняет поле группы. Быстрый ввод с чипами разбора, выполнение с Undo, лист правки.
// Разбор строки и создание — на сервере (/todos/parse, /todos/quick): дата-библиотека не попадает в бандл.
// 5.3: переключатель Todo | Event в быстром вводе (/events/parse, /events/quick), чип пересечений, полоса Schedule сверху.
import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type FormEvent } from 'react';
import type { CalRange, Todo, TodayView, TodoSection } from '@kityz/core';
import { api, useApi, useLive } from './api.ts';
import { Entity } from './entities/Entity.tsx';
import { Empty } from './cats/Empty.tsx';
import { LifeSwitch } from './life.tsx';
import { Mic, type VoiceResult } from './voice/Mic.tsx';
import { parseRememberCommand } from '@kityz/core';
import { autoGrow } from './icons.tsx';
import { dragSource } from './dnd.ts';
import { agentLabel } from './entities/agents.ts';
import { RowMenu, menuAt } from './menu.tsx';

interface Span { start: number; end: number; kind: string; text: string }
interface Parsed {
  kind: 'task' | 'reminder';
  title: string;
  due: { date: string; time: string | null } | null;
  /** Конец события (режим Event). */
  end?: { date: string; time: string | null } | null;
  /** Пересечения с занятыми событиями календаря (5.3). */
  overlaps?: { title: string; start: string; end: string }[];
  repeatText: string | null;
  repeatFrom: 'schedule' | 'completion';
  list: string | null;
  priority: 'low' | 'normal' | 'high' | 'urgent';
  reminders: ({ offsetMin: number } | { at: { date: string; time: string } })[];
  spans: Span[];
  warnings: string[];
}

const pad = (n: number) => String(n).padStart(2, '0');
export const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const addDays = (date: string, n: number) => {
  const d = new Date(`${date}T12:00:00`);
  d.setDate(d.getDate() + n);
  return localDate(d);
};
/** «Today», «Tomorrow», «Fri 9 Oct». */
export function dayLabel(date: string, today: string) {
  if (date === today) return 'Today';
  if (date === addDays(today, 1)) return 'Tomorrow';
  if (date === addDays(today, -1)) return 'Yesterday';
  return new Date(`${date}T12:00:00`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
}
const offsetText = (m: number) => (m === 0 ? 'at due time' : m % 1440 === 0 ? `${m / 1440} day${m > 1440 ? 's' : ''} before` : m % 60 === 0 ? `${m / 60} h before` : `${m} min before`);
/** Высокий и срочный — словом в бледной плашке у даты; обычный и низкий не помечаются. */
const PRIO_WORD = { low: '', normal: '', high: 'High', urgent: 'Urgent' } as const;
/** Колокольчик — монохромный, цвет только у котов (4.1). */
export const Bell = ({ label }: { label?: string }) => (
  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
    <path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15zM10 20a2 2 0 0 0 4 0" />
  </svg>
);

/** Полоса Schedule: события сегодня по времени; тап — день в календаре. */
function Schedule() {
  const today = localDate(new Date());
  const { data, reload } = useApi<CalRange>(`/calendar/range?from=${today}&to=${today}`);
  useLive((d) => (d.type === 'calendar.updated' || d.type === 'calendar.source.updated') && reload());
  const events = data?.items.filter((i) => i.kind === 'event') ?? [];
  if (!events.length) return null;
  return (
    <a className="schedule" href={`#/calendar/${today}`} aria-label="Today's schedule — open the day">
      {events.map((e) => (
        <span key={e.id} className={`schedule-item src-${e.sourceKind}`}>
          <span className="muted small">{e.allDay ? 'All day' : e.startTime}</span> {e.title}
        </span>
      ))}
    </a>
  );
}

type Prio = Todo['priority'];
type GroupBy = 'date' | 'list' | 'priority';
type Layout = 'board' | 'list';
type When = 'all' | 'today' | 'week' | 'overdue' | 'nodate';
type From = 'all' | 'me' | 'agents';
interface Prefs {
  layout: Layout;
  group: GroupBy;
  when: When;
  prio: Prio[];
  lists: string[];
  from: From;
  done: boolean;
}
interface Column {
  key: string;
  title: string;
  items: Todo[];
  /** Можно ли бросить сюда карточку (просроченные и «позже» — нет: дата у них не одна). Туда же можно добавить задачу. */
  drop: boolean;
}
interface Section {
  id: string;
  name: string;
  color?: number | undefined;
}
/** Секцию поставили на место другой (на Inbox — в начало: он всегда первый). Цвет сохраняется вместе с порядком, иначе он остался бы за местом. */
export function moveSection(sections: Section[], from: string, to: string) {
  const list = sections.filter((x) => x.id !== 'inbox').map((x, i) => ({ id: x.id, name: x.name, color: x.color ?? (i % 7) + 1 }));
  const a = list.findIndex((x) => x.id === from);
  const b = to === 'inbox' ? 0 : list.findIndex((x) => x.id === to);
  if (a < 0 || b < 0 || a === b) return null;
  list.splice(b, 0, ...list.splice(a, 1));
  return list;
}
/** Что подставить в окно новой задачи по колонке: день (null — без даты; не задан — сегодня), секцию или приоритет. */
interface Draft {
  date?: string | null;
  list?: string;
  priority?: Prio;
}
const TRANSLIT: Record<string, string> = { а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'c', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya' };
/** id секции из имени — латиница, цифры, дефис (это поле list задачи); занятый id получает номер. */
export function sectionId(name: string, taken: string[]): string {
  const base = [...name.toLowerCase()].map((c) => TRANSLIT[c] ?? c).join('').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20) || 'section';
  let id = base;
  for (let n = 2; taken.includes(id) || id === 'inbox'; n++) id = `${base}-${n}`;
  return id;
}

// Вид, группировка и фильтры — удобство этого устройства (localStorage), не данные.
const PREFS_KEY = 'astral.tasks';
const DEFAULT_PREFS: Prefs = { layout: 'board', group: 'date', when: 'all', prio: [], lists: [], from: 'all', done: false };
function loadPrefs(): Prefs {
  try {
    return { ...DEFAULT_PREFS, ...(JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as Partial<Prefs>) };
  } catch {
    return DEFAULT_PREFS;
  }
}
const PRIOS: [Prio, string][] = [
  ['urgent', 'Urgent'],
  ['high', 'High'],
  ['normal', 'Normal'],
  ['low', 'Low'],
];
const RANK: Record<Prio, number> = { urgent: 0, high: 1, normal: 2, low: 3 };
const WHEN: [When, string][] = [
  ['all', 'All open'],
  ['today', 'Today'],
  ['week', 'Next 7 days'],
  ['overdue', 'Overdue'],
  ['nodate', 'No date'],
];
const byDue = (a: Todo, b: Todo) =>
  (a.due?.date ?? '9999').localeCompare(b.due?.date ?? '9999') || (a.due?.time ?? '99').localeCompare(b.due?.time ?? '99') || RANK[a.priority] - RANK[b.priority];
const mine = (t: Todo) => !t.createdBy || t.createdBy === 'me';

function inWhen(t: Todo, when: When, today: string) {
  if (when === 'today') return !!t.due && t.due.date <= today;
  if (when === 'overdue') return !!t.due && t.due.date < today;
  if (when === 'week') return !!t.due && t.due.date <= addDays(today, 6);
  if (when === 'nodate') return !t.due;
  return true;
}
function pass(t: Todo, f: Prefs, today: string, q: string) {
  if (!inWhen(t, f.when, today)) return false;
  if (f.prio.length && !f.prio.includes(t.priority)) return false;
  if (f.lists.length && !f.lists.includes(t.list)) return false;
  if (f.from === 'me' && !mine(t)) return false;
  if (f.from === 'agents' && mine(t)) return false;
  return !q || `${t.title} ${t.notes} #${t.list}`.toLowerCase().includes(q);
}

/** Колонки по выбранному полю; перенос карточки в колонку меняет это поле. */
function columns(items: Todo[], group: GroupBy, sections: Section[], today: string): Column[] {
  if (group === 'list') return sections.map((x) => ({ key: `list:${x.id}`, title: x.name, items: items.filter((t) => t.list === x.id), drop: true }));
  if (group === 'priority') return PRIOS.map(([p, label]) => ({ key: `prio:${p}`, title: label, items: items.filter((t) => t.priority === p), drop: true }));
  const later = addDays(today, 7);
  const cols: Column[] = [
    { key: 'overdue', title: 'Overdue', items: items.filter((t) => t.due && t.due.date < today), drop: false },
    ...Array.from({ length: 7 }, (_, i) => addDays(today, i)).map((d) => ({ key: `date:${d}`, title: dayLabel(d, today), items: items.filter((t) => t.due?.date === d), drop: true })),
    { key: 'later', title: 'Later', items: items.filter((t) => t.due && t.due.date >= later), drop: false },
    { key: 'nodate', title: 'No date', items: items.filter((t) => !t.due), drop: true },
  ];
  // пустые «просрочено» и «позже» не нужны: туда всё равно нельзя бросить
  return cols.filter((c) => c.drop || c.items.length);
}

/** Широкий экран (десктоп): фильтры всегда видны колонкой; на телефоне — за кнопкой Filters. */
const WIDE = '(min-width: 1024px)';
export function useWide() {
  return useSyncExternalStore(
    (f) => {
      const m = matchMedia(WIDE);
      m.addEventListener('change', f);
      return () => m.removeEventListener('change', f);
    },
    () => matchMedia(WIDE).matches,
  );
}

export function Today() {
  const { data, reload } = useApi<TodayView>('/todos?days=31');
  const [toast, setToast] = useState<{ text: string; undo?: () => void } | null>(null);
  const [editing, setEditing] = useState<Todo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [prefs, setPrefs] = useState(loadPrefs);
  const [query, setQuery] = useState('');
  const wide = useWide();
  // телефон: поиск, вид, группировка и фильтры — за кнопкой ⋯; колонки на весь экран, свайп между ними
  const [railOpen, setRailOpen] = useState(false);
  const [page, setPage] = useState(0);
  const [adding, setAdding] = useState<Draft | null>(null);
  const [naming, setNaming] = useState<{ section: Section | null } | null>(null);
  const { data: stored, reload: reloadSections } = useApi<TodoSection[]>('/todos/sections');
  // перенесённые карточки до ответа сервера (оптимистично); новый ответ их сбрасывает
  const [moved, setMoved] = useState<Record<string, Partial<Todo>>>({});
  useLive((d) => (d.type === 'todo.updated' || d.type === 'reminder.updated') && (reload(), reloadSections()));
  useEffect(() => setMoved({}), [data]);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 5_000);
    return () => clearTimeout(t);
  }, [toast]);
  const set = (p: Partial<Prefs>) =>
    setPrefs((cur) => {
      const next = { ...cur, ...p };
      try {
        localStorage.setItem(PREFS_KEY, JSON.stringify(next));
      } catch {}
      return next;
    });

  const run = (p: Promise<unknown>) => p.then(reload, (e: Error) => setError(e.message));
  const complete = (t: Todo) =>
    run(api(`/todos/${t.id}/complete`, { method: 'POST' }).then(() => setToast({ text: `Done · ${t.title}`, undo: () => void run(api(`/todos/${t.id}/undo`, { method: 'POST' })) })));
  const snooze = (t: Todo, until: { date: string; time: string | null }) => run(api(`/todos/${t.id}/snooze`, { method: 'POST', body: { until } }).then(() => setToast({ text: `Moved to ${dayLabel(until.date, data!.today)}${until.time ? ` ${until.time}` : ''}` })));

  const v = data;
  const today = v?.today ?? localDate(new Date());
  const all = v ? [...v.overdue, ...v.todayItems, ...v.tomorrow, ...v.upcoming, ...v.nodate].map((t) => (moved[t.id] ? { ...t, ...moved[t.id] } : t)) : [];
  // секции: Inbox, сохранённые по порядку, затем списки из задач, которых нет среди секций (#admin)
  const named: Section[] = [{ id: 'inbox', name: 'Inbox' }, ...(stored ?? [])];
  const sections: Section[] = [...named,...[...new Set(all.map((t) => t.list))].filter((l) => !named.some((x) => x.id === l)).map((l) => ({ id: l, name: `#${l}` }))];
  const nameOf = (id: string) => sections.find((x) => x.id === id)?.name ?? `#${id}`;
  // section colour (Inbox stays neutral): the saved one, otherwise by place in the list — column, card accent, sidebar dot
  const colorOf = (id: string) => (id === 'inbox' ? undefined : `var(--cat-${sections.find((x) => x.id === id)?.color ?? ((Math.max(1, sections.findIndex((x) => x.id === id)) - 1) % 7) + 1})`);
  const q = query.trim().toLowerCase();
  const shown = all.filter((t) => pass(t, prefs, today, q)).sort(byDue);
  const cols = columns(shown, prefs.group, sections.filter((x) => !prefs.lists.length || prefs.lists.includes(x.id)), today);
  const saveSections = (list: TodoSection[]) => api('/todos/sections', { method: 'PUT', body: list }).then(reloadSections, (e: Error) => setError(e.message));
  /** Колонку секции перетащили или сдвинули из меню; ключи колонок — «list:<id>». */
  const reorder = (from: string, to: string) => {
    const next = stored && moveSection(sections, from.slice(5), to.slice(5));
    if (next) void saveSections(next);
  };
  /** Новая секция в конец списка; возвращает её id (поле list задачи). */
  const addSection = async (name: string) => {
    const id = sectionId(name, sections.map((y) => y.id));
    await api('/todos/sections', { method: 'PUT', body: [...(stored ?? []), { id, name }] });
    reloadSections();
    return id;
  };
  /** Удалить секцию: её задачи переезжают в Inbox, потом секция исчезает из списка. */
  const removeSection = (x: Section) =>
    run(
      Promise.all(all.filter((t) => t.list === x.id).map((t) => api(`/todos/${t.id}`, { method: 'PATCH', body: { list: 'inbox' } }))).then(() =>
        saveSections((stored ?? []).filter((y) => y.id !== x.id)),
      ),
    );
  const draftFor = (key: string): Draft => {
    const list = prefs.lists.length === 1 ? { list: prefs.lists[0]! } : {};
    if (key.startsWith('date:')) return { ...list, date: key.slice(5) };
    if (key === 'nodate') return { ...list, date: null };
    if (key.startsWith('list:')) return { list: key.slice(5) };
    if (key.startsWith('prio:')) return { ...list, priority: key.slice(5) as Prio };
    return list;
  };
  const overdue = all.filter((t) => t.due && t.due.date < today).length;
  // страницы свайпа на телефоне: колонки и «+ Add section» в конце группировки по секциям
  const pages = [...cols.map((c) => c.key), ...(prefs.group === 'list' ? ['add'] : [])];
  const filtered = prefs.when !== 'all' || prefs.prio.length > 0 || prefs.lists.length > 0 || prefs.from !== 'all' || !!q;

  /** Карточку бросили в колонку: меняем поле группы; Undo возвращает как было. */
  const drop = (id: string, key: string) => {
    const t = all.find((x) => x.id === id);
    if (!t) return;
    let patch: Partial<Todo> | null = null;
    let label = '';
    if (key.startsWith('date:')) {
      const date = key.slice(5);
      if (t.due?.date !== date) (patch = { due: { date, time: t.due?.time ?? null } }), (label = dayLabel(date, today));
    } else if (key === 'nodate') {
      if (t.repeat) return setError('A repeating task needs a date — open it and turn off the repeat first.');
      if (t.due) (patch = { due: null }), (label = 'No date');
    } else if (key.startsWith('list:')) {
      const list = key.slice(5);
      if (t.list !== list) (patch = { list }), (label = nameOf(list));
    } else if (key.startsWith('prio:')) {
      const priority = key.slice(5) as Prio;
      if (t.priority !== priority) (patch = { priority }), (label = PRIOS.find(([p]) => p === priority)![1]);
    }
    if (!patch) return;
    const before: Partial<Todo> = { due: t.due, list: t.list, priority: t.priority };
    const back = Object.fromEntries(Object.keys(patch).map((k) => [k, before[k as keyof Todo]]));
    setError(null);
    setMoved((m) => ({ ...m, [id]: patch! }));
    void api(`/todos/${id}`, { method: 'PATCH', body: patch }).then(
      () => (reload(), setToast({ text: `${t.title} → ${label}`, undo: () => void run(api(`/todos/${id}`, { method: 'PATCH', body: back })) })),
      (e: Error) => (setMoved(({ [id]: _, ...rest }) => rest), setError(e.message)),
    );
  };

  const card = (t: Todo) => <TaskCard key={t.id} t={t} today={today} section={nameOf(t.list)} color={colorOf(t.list)} showDay={prefs.group !== 'date'} onDone={complete} onSnooze={snooze} onEdit={setEditing} onDrop={drop} sections={sections} />;
  const doneCol = prefs.done && v && v.done.length > 0 && (
    <section className="task-col done-col">
      <header className="task-col-head">
        <span className="section-title">Done today</span>
        <span className="panel-count">{v.done.length}</span>
      </header>
      <ul className="list todos">
        {v.done.map((t) => (
          <li key={`${t.id}-${t.completedAt}`} className="todo done">
            <span className="todo-check on" aria-hidden="true" />
            <span className="grow ellipsis">{t.title}</span>
          </li>
        ))}
      </ul>
    </section>
  );
  const toggle = <T,>(list: T[], x: T) => (list.includes(x) ? list.filter((y) => y !== x) : [...list, x]);

  return (
    <section className={`today tasks layout-${prefs.layout}`}>
      <LifeSwitch at="today" />
      <header className="screen-head today-head">
        <div>
          <h1>Tasks</h1>
          <div className="muted small hud-count">
            {v ? `${all.length} open · ${overdue} overdue · ${v.done.length} done today` : '…'}
          </div>
        </div>
        <span className="today-cat" aria-hidden="true">
          <Entity agent="life" size={56} state={v && !all.length && v.done.length ? 'success' : 'idle'} />
        </span>
        {!wide && (
          <button type="button" className={`icon-btn task-opts${railOpen || filtered ? ' on' : ''}`} aria-label="Search, view and filters" aria-expanded={railOpen} onClick={() => setRailOpen(!railOpen)}>
            ⋯
          </button>
        )}
      </header>
      {wide && <Schedule />}
      {(wide || railOpen) && <div className="task-tools">
        <input type="search" className="task-search" placeholder="Search tasks" aria-label="Search tasks" value={query} onChange={(e) => setQuery(e.target.value)} />
        <div className="segmented" role="radiogroup" aria-label="Layout">
          {(['board', 'list'] as const).map((l) => (
            <button key={l} type="button" role="radio" aria-checked={prefs.layout === l} className={prefs.layout === l ? 'on' : ''} onClick={() => set({ layout: l })}>
              {l === 'board' ? 'Board' : 'List'}
            </button>
          ))}
        </div>
        <div className="segmented" role="radiogroup" aria-label="Group by">
          {(['date', 'list', 'priority'] as const).map((g) => (
            <button key={g} type="button" role="radio" aria-checked={prefs.group === g} className={prefs.group === g ? 'on' : ''} onClick={() => { set({ group: g }); setPage(0); }}>
              {g === 'date' ? 'Date' : g === 'list' ? 'Section' : 'Priority'}
            </button>
          ))}
        </div>
      </div>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="task-dash">
        {(wide || railOpen) && <aside className="task-rail" aria-label="Filters">
          <div className="rail-group">
            <span className="group-head">View</span>
            {WHEN.map(([w, label]) => (
              <button key={w} type="button" className={`rail-item${prefs.when === w ? ' on' : ''}`} aria-pressed={prefs.when === w} onClick={() => set({ when: w })}>
                <span className="grow">{label}</span>
                <span className="rail-count">{all.filter((t) => inWhen(t, w, today)).length}</span>
              </button>
            ))}
          </div>
          <div className="rail-group">
            <span className="group-head">Priority</span>
            {PRIOS.map(([p, label]) => (
              <button key={p} type="button" className={`rail-item${prefs.prio.includes(p) ? ' on' : ''}`} aria-pressed={prefs.prio.includes(p)} onClick={() => set({ prio: toggle(prefs.prio, p) })}>
                <span className="grow">{label}</span>
                <span className="rail-count">{all.filter((t) => t.priority === p).length}</span>
              </button>
            ))}
          </div>
          <div className="rail-group">
            <span className="group-head">Sections</span>
            {sections.map((x) => (
              <button key={x.id} type="button" className={`rail-item${prefs.lists.includes(x.id) ? ' on' : ''}`} aria-pressed={prefs.lists.includes(x.id)} onClick={() => set({ lists: toggle(prefs.lists, x.id) })}>
                <span className="sec-dot" style={colorOf(x.id) ? { background: colorOf(x.id) } : undefined} />
                <span className="grow">{x.name}</span>
                <span className="rail-count">{all.filter((t) => t.list === x.id).length}</span>
              </button>
            ))}
            <button type="button" className="rail-item rail-add" onClick={() => setNaming({ section: null })}>
              + New section
            </button>
          </div>
          <div className="rail-group">
            <span className="group-head">From</span>
            {(['all', 'me', 'agents'] as const).map((f) => (
              <button key={f} type="button" className={`rail-item${prefs.from === f ? ' on' : ''}`} aria-pressed={prefs.from === f} onClick={() => set({ from: f })}>
                <span className="grow">{f === 'all' ? 'Everyone' : f === 'me' ? 'Me' : 'Agents'}</span>
              </button>
            ))}
          </div>
          <label className="rail-check small">
            <input type="checkbox" checked={prefs.done} onChange={(e) => set({ done: e.target.checked })} /> Show done today
          </label>
          {filtered && (
            <button type="button" className="link small" onClick={() => (setQuery(''), set({ when: 'all', prio: [], lists: [], from: 'all' }))}>
              Clear filters
            </button>
          )}
        </aside>}
        {!wide && prefs.layout === 'board' && pages.length > 1 && (
          <div className="task-pager" aria-hidden="true">
            {pages.map((key, i) => (
              <span key={key} className={i === page ? 'on' : ''} />
            ))}
          </div>
        )}
        <div
          key={prefs.group}
          className={prefs.layout === 'board' ? 'task-board' : 'task-list'}
          onScroll={(e) => {
            const b = e.currentTarget;
            const i = Math.round(b.scrollLeft / Math.max(1, b.clientWidth));
            if (i !== page) setPage(i);
          }}
        >
          {cols.map((c, i) => {
            const movable = c.key.startsWith('list:') && c.key !== 'list:inbox';
            // соседняя видимая колонка, с которой можно поменяться из меню (Inbox не двигается)
            const near = (step: number) => {
              const key = cols[i + step]?.key;
              return movable && key && key !== 'list:inbox' ? () => reorder(c.key, key) : undefined;
            };
            return (
            <section key={c.key} className="task-col" style={c.key.startsWith('list:') && colorOf(c.key.slice(5)) ? ({ '--sec': colorOf(c.key.slice(5)) } as CSSProperties) : undefined} data-drop={c.drop ? c.key : undefined} aria-label={c.title}>
              <header className={`task-col-head${movable ? ' movable' : ''}`} {...(movable && dragSource(c.key, reorder))}>
                <span className="section-title">{c.title}</span>
                <span className="panel-count">{c.items.length}</span>
                <span className="grow" />
                {movable && (
                  <SectionMenu name={c.title} horizontal={prefs.layout === 'board'} onBack={near(-1)} onForward={near(1)} onRename={() => setNaming({ section: sections.find((x) => `list:${x.id}` === c.key)! })} onRemove={() => void removeSection(sections.find((x) => `list:${x.id}` === c.key)!)} />
                )}
              </header>
              <ul className="list todos">
                {c.key === `date:${today}` &&
                  v?.reminders.map((r) => (
                    <li key={r.id} className="todo reminder-row">
                      <span className="todo-bell"><Bell label="Reminder" /></span>
                      <span className="grow ellipsis">{r.text}</span>
                      <span className="muted small">{new Date(r.dueAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}</span>
                    </li>
                  ))}
                {c.items.map(card)}
              </ul>
              {c.drop && (
                <button type="button" className="add-task" onClick={() => setAdding(draftFor(c.key))}>
                  + Add task
                </button>
              )}
            </section>
            );
          })}
          {prefs.group === 'list' && (
            <section className="task-col add-col" aria-label="New section">
              <button type="button" className="add-task" onClick={() => setNaming({ section: null })}>
                + Add section
              </button>
            </section>
          )}
          {doneCol}
        </div>
      </div>
      {v && !all.length && <Empty agent="life" clip="sit">{v.done.length ? 'All done.' : 'Nothing to do.'}</Empty>}
      {toast && (
        <div className="toast today-toast" role="status">
          {toast.text}
          {toast.undo && (
            <button className="link" onClick={() => (toast.undo!(), setToast(null))}>
              Undo
            </button>
          )}
        </div>
      )}
      {editing && <EditSheet t={editing} today={today} sections={sections} onClose={() => setEditing(null)} onSaved={() => (setEditing(null), reload())} />}
      {adding && <AddSheet draft={adding} sections={sections} today={today} onNewSection={addSection} onClose={() => setAdding(null)} onAdded={(t) => (setAdding(null), reload(), setToast({ text: `Added · ${t}` }))} />}
      {naming && (
        <NameSheet
          section={naming.section}
          onClose={() => setNaming(null)}
          onSave={(name) => {
            const list = stored ?? [];
            const x = naming.section;
            setNaming(null);
            // переименование неизвестного списка (#admin) делает его настоящей секцией с тем же id
            if (!x) return void addSection(name).catch((e: Error) => setError(e.message));
            void saveSections(list.some((y) => y.id === x.id) ? list.map((y) => (y.id === x.id ? { ...y, name } : y)) : [...list, { id: x.id, name }]);
          }}
        />
      )}
    </section>
  );
}

function TaskCard({ t, today, section, color, showDay, onDone, onSnooze, onEdit, onDrop, sections }: { sections: Section[]; t: Todo; today: string; section: string; color?: string | undefined; showDay: boolean; onDone: (t: Todo) => void; onSnooze: (t: Todo, u: { date: string; time: string | null }) => void; onEdit: (t: Todo) => void; onDrop: (id: string, target: string) => void }) {
  const [menu, setMenu] = useState<CSSProperties | null>(null);
  const when = t.due ? `${showDay ? `${dayLabel(t.due.date, today)} · ` : ''}${t.due.time ?? 'all day'}` : null;
  const soon = new Date(Date.now() + 3_600_000);
  const options: [string, { date: string; time: string | null }][] = [
    ['+1 hour', { date: localDate(soon), time: `${pad(soon.getHours())}:${pad(soon.getMinutes())}` }],
    ['Tonight 19:00', { date: today, time: '19:00' }],
    ['Tomorrow', { date: addDays(today, 1), time: t.due?.time ?? null }],
    ['Next week', { date: addDays(today, 7), time: t.due?.time ?? null }],
  ];
  return (
    <li className={`todo todo-card prio-${t.priority}`} style={color ? ({ '--sec': color } as CSSProperties) : undefined} {...dragSource(t.id, onDrop)}>
      <button className="todo-check" role="checkbox" aria-checked="false" aria-label={`Done: ${t.title}`} data-nodrag onClick={() => onDone(t)} />
      <button className="todo-main" onClick={() => onEdit(t)}>
        <span className="todo-title">{t.title}</span>
        <span className="todo-meta muted small">
          {PRIO_WORD[t.priority] && <span className={`pill prio-pill prio-${t.priority}`}>{PRIO_WORD[t.priority]}</span>}
          {when && <span>{when}</span>}
          {t.repeat && <span title={t.repeatText ?? 'Repeats'}>↻</span>}
          {t.reminders.some((r) => r.status === 'pending') && <span title="Reminder"><Bell /></span>}
          {t.list !== 'inbox' && <span className="sec-tag">{section.startsWith('#') ? section : `#${section}`}</span>}
          {!mine(t) && <span className="chip-from">{agentLabel(t.createdBy!)}</span>}
        </span>
      </button>
      <div className="todo-more" data-nodrag>
        <button className="icon-btn" aria-label={`More for ${t.title}`} aria-haspopup="menu" aria-expanded={!!menu} onClick={(e) => setMenu(menuAt(e.currentTarget))}>
          ⋯
        </button>
        {menu && (
          <RowMenu at={menu} label={`Task ${t.title}`} onClose={() => setMenu(null)}>
            <span className="menu-label">Move the date</span>
            {options.map(([label, u]) => (
              <button key={label} role="menuitem" onClick={() => (setMenu(null), onSnooze(t, u))}>
                {label}
              </button>
            ))}
            <button role="menuitem" onClick={() => (setMenu(null), onEdit(t))}>
              Edit task…
            </button>
            {/* перенос в другую секцию без перетаскивания — на телефоне надёжнее */}
            {sections.some((x) => x.id !== t.list) && <span className="menu-label">Move to section</span>}
            {sections.filter((x) => x.id !== t.list).map((x) => (
              <button key={x.id} role="menuitem" onClick={() => (setMenu(null), onDrop(t.id, `list:${x.id}`))}>
                {x.name}
              </button>
            ))}
          </RowMenu>
        )}
      </div>
    </li>
  );
}

/** Меню колонки секции: переименовать, удалить (с подтверждением; задачи уходят в Inbox). */
function SectionMenu({ name, horizontal, onBack, onForward, onRename, onRemove }: { name: string; horizontal: boolean; onBack?: (() => void) | undefined; onForward?: (() => void) | undefined; onRename: () => void; onRemove: () => void }) {
  const [open, setOpen] = useState<CSSProperties | null>(null);
  const [sure, setSure] = useState(false);
  return (
    <div className="todo-more" data-nodrag>
      <button type="button" className="icon-btn" aria-label={`Section ${name}`} aria-haspopup="menu" aria-expanded={!!open} onClick={(e) => (setOpen(menuAt(e.currentTarget)), setSure(false))}>
        ⋯
      </button>
      {open && (
        <RowMenu at={open} label={`Section ${name}`} onClose={() => setOpen(null)}>
          <button role="menuitem" onClick={() => (setOpen(null), onRename())}>
            Rename
          </button>
          {/* то же, что перетаскивание, — для клавиатуры и телефона */}
          {onBack && (
            <button role="menuitem" onClick={() => (setOpen(null), onBack())}>
              {horizontal ? 'Move left' : 'Move up'}
            </button>
          )}
          {onForward && (
            <button role="menuitem" onClick={() => (setOpen(null), onForward())}>
              {horizontal ? 'Move right' : 'Move down'}
            </button>
          )}
          <button role="menuitem" className="danger-item" onClick={() => (sure ? (setOpen(null), onRemove()) : setSure(true))}>
            {sure ? 'Delete — tasks go to Inbox' : 'Delete'}
          </button>
        </RowMenu>
      )}
    </div>
  );
}

/** Имя секции: новая или переименование. */
function NameSheet({ section, onClose, onSave }: { section: Section | null; onClose: () => void; onSave: (name: string) => void }) {
  const [name, setName] = useState(section && !section.name.startsWith('#') ? section.name : (section?.id ?? ''));
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => dialog.current?.showModal(), []);
  return (
    <dialog ref={dialog} className="sheet" onClose={onClose} aria-label={section ? 'Rename section' : 'New section'}>
      <form className="stack" onSubmit={(e) => (e.preventDefault(), name.trim() && onSave(name.trim()))}>
        <span className="group-head">{section ? 'Rename section' : 'New section'}</span>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Work, Home, Projects…" aria-label="Section name" maxLength={40} required autoFocus />
        <div className="row">
          <button type="submit" disabled={!name.trim()}>
            {section ? 'Save' : 'Create'}
          </button>
          <button type="button" className="secondary" onClick={() => dialog.current?.close()}>
            Cancel
          </button>
        </div>
      </form>
    </dialog>
  );
}

/** Новая задача из колонки: день, секция или приоритет колонки уже подставлены; без дня колонки — сегодня. */
function AddSheet({ draft, sections, today, onNewSection, onClose, onAdded }: { draft: Draft; sections: Section[]; today: string; onNewSection: (name: string) => Promise<string>; onClose: () => void; onAdded: (title: string) => void }) {
  const [title, setTitle] = useState('');
  const [notes, setNotes] = useState('');
  const [date, setDate] = useState(draft.date === undefined ? today : (draft.date ?? ''));
  // имя новой секции прямо из окна задачи (null — выбрана существующая)
  const [newSection, setNewSection] = useState<string | null>(null);
  const [time, setTime] = useState('');
  const [priority, setPriority] = useState<Prio>(draft.priority ?? 'normal');
  const [list, setList] = useState(draft.list ?? 'inbox');
  const [error, setError] = useState<string | null>(null);
  // пока запрос идёт, второй не отправить (и не завести дважды новую секцию)
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => dialog.current?.showModal(), []);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const target = newSection?.trim() ? await onNewSection(newSection.trim()) : list;
      await api('/todos', { method: 'POST', body: { title, ...(notes.trim() && { notes }), due: date ? { date, time: time || null } : null, priority, list: target } });
      onAdded(title);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };
  return (
    <dialog ref={dialog} className="sheet add-sheet" onClose={onClose} aria-label="Add task">
      <form className="stack" onSubmit={save}>
        <span className="group-head">Add task</span>
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Task name" aria-label="Task name" maxLength={200} required autoFocus />
        <textarea value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Description" aria-label="Description" rows={2} />
        <div className="sheet-field">
          <span className="group-head">Date</span>
          <div className="chips" role="radiogroup" aria-label="Date">
            {(
              [
                ['Today', today],
                ['Tomorrow', addDays(today, 1)],
                ['Next week', addDays(today, 7)],
                ['No date', ''],
              ] as const
            ).map(([label, d]) => (
              <button key={label} type="button" role="radio" aria-checked={date === d} className={`chip${date === d ? ' on' : ''}`} onClick={() => (setDate(d), d || setTime(''))}>
                {label}
              </button>
            ))}
          </div>
          <div className="row wrap">
            <input type="date" value={date} min={addDays(today, -365)} onChange={(e) => setDate(e.target.value)} aria-label="Date" />
            {date && <input type="time" value={time} onChange={(e) => setTime(e.target.value)} aria-label="Time (empty — all day)" className="narrow-time" />}
          </div>
        </div>
        <div className="sheet-field">
          <span className="group-head">Priority</span>
          <div className="chips" role="radiogroup" aria-label="Priority">
            {PRIOS.map(([p, label]) => (
              <button key={p} type="button" role="radio" aria-checked={priority === p} className={`chip${priority === p ? ' on' : ''}`} onClick={() => setPriority(p)}>
                {label}
              </button>
            ))}
          </div>
        </div>
        <div className="sheet-field">
          <span className="group-head">Section</span>
          <div className="chips" role="radiogroup" aria-label="Section">
            {sections.map((x) => (
              <button key={x.id} type="button" role="radio" aria-checked={newSection === null && list === x.id} className={`chip${newSection === null && list === x.id ? ' on' : ''}`} onClick={() => (setList(x.id), setNewSection(null))}>
                {x.name}
              </button>
            ))}
            <button type="button" role="radio" aria-checked={newSection !== null} className={`chip${newSection !== null ? ' on' : ''}`} onClick={() => setNewSection(newSection ?? '')}>
              + New section
            </button>
          </div>
          {newSection !== null && <input value={newSection} onChange={(e) => setNewSection(e.target.value)} placeholder="Work, Home, Projects…" aria-label="New section name" maxLength={40} autoFocus />}
        </div>
        {error && <p className="error small">{error}</p>}
        <div className="row">
          <button type="submit" disabled={busy || !title.trim()}>
            {busy ? 'Adding…' : 'Add task'}
          </button>
          <button type="button" className="secondary" onClick={() => dialog.current?.close()}>
            Cancel
          </button>
        </div>
      </form>
    </dialog>
  );
}

/** Быстрый ввод: разбор на сервере с debounce, чипы показывают, что понято; тап по чипу — «не это». */
/** «Thu 8 Oct 10:30–11:15», «12 Nov – 15 Nov». */
function whenLabel(due: { date: string; time: string | null }, end: { date: string; time: string | null } | null | undefined, today: string) {
  const start = `${dayLabel(due.date, today)}${due.time ? ` ${due.time}` : ''}`;
  if (!end) return start;
  if (end.date === due.date) return end.time ? `${start}–${end.time}` : start;
  return `${start} – ${dayLabel(end.date, today)}${end.time ? ` ${end.time}` : ''}`;
}

export function QuickAdd({ onAdded, mode: initial = 'todo' }: { onAdded: () => void; mode?: 'todo' | 'event' }) {
  const [mode, setMode] = useState(initial);
  const [text, setText] = useState('');
  const [ignore, setIgnore] = useState<number[]>([]);
  const [p, setP] = useState<Parsed | null>(null);
  // трата («кофе 4.50 #friends», 5.7): сразу в учёт Money, не todo
  const [money, setMoney] = useState<{ chip: string } | null>(null);
  // голос (6.1): цель вопроса или обращения к агенту — в превью, отправка только по кнопке
  const [voice, setVoice] = useState<VoiceResult['route'] | null>(null);
  const fromVoice = (r: VoiceResult) => {
    setText(r.route.text);
    setIgnore([]);
    setError(null);
    setVoice(r.route.target === 'chat' || r.route.target === 'message' ? r.route : null);
    if (r.route.target === 'event') setMode('event');
    else if (r.route.target !== 'chat' && r.route.target !== 'message') setMode('todo');
  };
  const sendToAgent = async (agent: string) => {
    await api(`/agents/${agent}/messages`, { method: 'POST', body: { text } }).then(() => (setText(''), setVoice(null), setP(null)), (e: Error) => setError(e.message));
  };
  const [error, setError] = useState<string | null>(null);
  // «запомни: …» (6.4): лист подтверждения — текст, тип, для кого; без Life
  const remember = mode === 'todo' ? parseRememberCommand(text) : null;
  const [memType, setMemType] = useState<string | null>(null);
  const [memScope, setMemScope] = useState('team');
  const { data: agentList } = useApi<{ id: string; name: string }[]>(remember ? '/agents' : null);
  const seq = useRef(0);
  useEffect(() => {
    if (!text.trim()) return (setP(null), setMoney(null));
    const n = ++seq.current;
    const t = setTimeout(() => {
      void api<Parsed>(mode === 'event' ? '/events/parse' : '/todos/parse', { method: 'POST', body: { text, ignore } }).then((r) => n === seq.current && setP(r), () => {});
      if (mode === 'todo') void api<{ money: { chip: string } | null }>('/money/parse', { method: 'POST', body: { text } }).then((r) => n === seq.current && setMoney(r.money), () => setMoney(null));
      else setMoney(null);
    }, 150);
    return () => clearTimeout(t);
  }, [text, ignore, mode]);

  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (!text.trim()) return;
    try {
      if (remember) await api('/memory', { method: 'POST', body: { text: remember.text, type: memType ?? remember.type, scope: memScope } });
      else if (money && mode === 'todo') await api('/money/quick', { method: 'POST', body: { text } });
      else await api(mode === 'event' ? '/events/quick' : '/todos/quick', { method: 'POST', body: { text, ignore } });
      setMoney(null);
      setVoice(null);
      setMemType(null);
      setText('');
      setIgnore([]);
      setP(null);
      setError(null);
      onAdded();
    } catch (err) {
      setError((err as Error).message);
    }
  };
  const askSweden = async () => {
    await api('/agents/life/messages', { method: 'POST', body: { text: `Add to my todos: ${text}` } });
    setText('');
    setP(null);
  };
  const today = localDate(new Date());
  const span = (kind: string) => p?.spans.find((s) => s.kind === kind);
  const chips: [string, Span | undefined][] = money
    ? [[money.chip, undefined]]
    : p
    ? [
        ...(p.kind === 'reminder' ? ([['Reminder', undefined]] as [string, Span | undefined][]) : []),
        ...(p.due ? ([[whenLabel(p.due, mode === 'event' ? p.end : null, today), span('date')]] as [string, Span | undefined][]) : []),
        ...(p.repeatText ? ([[p.repeatText, span('repeat')]] as [string, Span | undefined][]) : []),
        ...(p.repeatFrom === 'completion' ? ([['After done', span('repeatFrom')]] as [string, Span | undefined][]) : []),
        ...(p.priority !== 'normal' ? ([[p.priority[0]!.toUpperCase() + p.priority.slice(1), span('priority')]] as [string, Span | undefined][]) : []),
        ...(p.list ? ([[`#${p.list}`, span('list')]] as [string, Span | undefined][]) : []),
        ...p.reminders.map((r, i): [string, Span | undefined] => ['offsetMin' in r ? `Remind ${offsetText(r.offsetMin)}` : `Remind ${r.at.time}`, p.spans.filter((s) => s.kind === 'reminder')[i]]),
      ]
    : [];
  return (
    <form className="quick-add card" onSubmit={add}>
      <div className="segmented quick-mode" role="radiogroup" aria-label="Add as">
        {(['todo', 'event'] as const).map((m) => (
          <button key={m} type="button" role="radio" aria-checked={mode === m} className={mode === m ? 'on' : ''} onClick={() => (setMode(m), setIgnore([]), setError(null))}>
            {m === 'todo' ? 'Todo' : 'Event'}
          </button>
        ))}
      </div>
      <div className="row">
        <Mic onResult={fromVoice} />
        <textarea
          rows={1}
          ref={autoGrow}
          value={text}
          onChange={(e) => (setText(e.target.value), setIgnore([]))}
          onKeyDown={(e) => e.key === 'Enter' && !e.shiftKey && (e.preventDefault(), e.currentTarget.form?.requestSubmit())}
          placeholder={mode === 'event' ? 'Dentist Thu 10:30-11:15' : 'Call the bank tomorrow 10:00'}
          aria-label={mode === 'event' ? 'Add an event' : 'Add a todo'}
          maxLength={500}
          enterKeyHint="done"
        />
        <button type="submit" disabled={!text.trim()}>
          Add
        </button>
      </div>
      {voice && text.trim() && (
        <div className="row small voice-target">
          <span className="grow muted">{voice.target === 'message' ? voice.note : `Sounds like a question for ${voice.agent === 'life' ? 'Life' : voice.agent}`}</span>
          <button type="button" className="secondary small" onClick={() => void sendToAgent(voice.agent ?? 'life')}>
            {voice.target === 'message' || voice.agent === 'life' ? 'Ask Life' : 'Send to chat'}
          </button>
          <button type="button" className="link small" onClick={() => setVoice(null)}>
            Keep as todo
          </button>
        </div>
      )}
      {remember && (
        <div className="row small remember-sheet" aria-label="Remember">
          <span className="grow">Remember: {remember.text}</span>
          <select value={memType ?? remember.type} onChange={(e) => setMemType(e.target.value)} aria-label="Type">
            {['preference', 'decision', 'fact', 'episode'].map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
          <select value={memScope} onChange={(e) => setMemScope(e.target.value)} aria-label="For">
            <option value="team">Team</option>
            {agentList?.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </div>
      )}
      {!remember && chips.length > 0 && (
        <div className="chips" aria-label="Understood as">
          {chips.map(([label, s]) => (
            <button key={label} type="button" className="chip" title={s ? 'Tap if this is not what you meant' : undefined} disabled={!s} onClick={() => s && setIgnore([...ignore, s.start])}>
              {label}
              {s && <span aria-hidden="true"> ×</span>}
            </button>
          ))}
        </div>
      )}
      {!!p?.overlaps?.length && (
        <div className="chips" aria-label="Overlaps">
          {p.overlaps.map((o) => (
            <span key={`${o.title}${o.start}`} className="chip chip-warn">
              ⧉ Overlaps: {o.title} {o.start}–{o.end}
            </span>
          ))}
        </div>
      )}
      {p?.warnings.map((w) => (
        <p key={w} className="muted small">
          {w}
          {/look like a date/.test(w) && mode === 'todo' && (
            <button type="button" className="link small" onClick={() => void askSweden()}>
              Ask Life
            </button>
          )}
        </p>
      ))}
      {error && <p className="error small">{error}</p>}
    </form>
  );
}

const REPEATS: [string, string, (due: { date: string }) => string | null][] = [
  ['none', 'Does not repeat', () => null],
  ['daily', 'Every day', () => 'FREQ=DAILY'],
  ['weekdays', 'Weekdays', () => 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR'],
  ['weekly', 'Every week on this day', (d) => `FREQ=WEEKLY;BYDAY=${['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'][new Date(`${d.date}T12:00:00`).getDay()]}`],
  ['monthly', 'Every month on this date', (d) => `FREQ=MONTHLY;BYMONTHDAY=${Number(d.date.slice(8))}`],
  ['yearly', 'Every year', () => 'FREQ=YEARLY'],
  ['custom', 'Custom…', () => null],
];
const REMIND = [0, 15, 60, 1440] as const;

/** Лист правки: без RRULE на экране — пресеты и простой конструктор «каждые N дней/недель/месяцев». */
function EditSheet({ t, today, sections, onClose, onSaved }: { t: Todo; today: string; sections: Section[]; onClose: () => void; onSaved: () => void }) {
  const [title, setTitle] = useState(t.title);
  const [notes, setNotes] = useState(t.notes);
  const [date, setDate] = useState(t.due?.date ?? '');
  const [time, setTime] = useState(t.due?.time ?? '');
  const [allDay, setAllDay] = useState(!t.due?.time);
  const preset = !t.repeat ? 'none' : (REPEATS.find(([k, , f]) => k !== 'custom' && k !== 'none' && t.due && f(t.due) === t.repeat)?.[0] ?? 'custom');
  const [repeat, setRepeat] = useState(preset);
  const m = /FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)(?:;INTERVAL=(\d+))?/.exec(t.repeat ?? '');
  const [every, setEvery] = useState(Number(m?.[2] ?? 1));
  const [unit, setUnit] = useState(m?.[1] ?? 'DAILY');
  const [afterDone, setAfterDone] = useState(t.repeatFrom === 'completion');
  const [list, setList] = useState(t.list);
  const [priority, setPriority] = useState(t.priority);
  const [reminders, setReminders] = useState<number[]>(t.reminders.filter((r) => r.offsetMin !== null).map((r) => r.offsetMin!));
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => dialog.current?.showModal(), []);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    const due = date ? { date, time: allDay || !time ? null : time } : null;
    const rule = repeat === 'custom' ? `FREQ=${unit}${every > 1 ? `;INTERVAL=${every}` : ''}` : due ? REPEATS.find(([k]) => k === repeat)![2](due) : null;
    try {
      await api(`/todos/${t.id}`, {
        method: 'PATCH',
        body: { title, notes, due, repeat: rule, repeatFrom: afterDone ? 'completion' : 'schedule', list, priority, ...(due && { reminders: reminders.map((offsetMin) => ({ offsetMin })) }) },
      });
      onSaved();
    } catch (err) {
      setError((err as Error).message);
    }
  };
  const remove = async () => {
    await api(`/todos/${t.id}`, { method: 'DELETE' });
    onSaved();
  };
  return (
    <dialog ref={dialog} className="sheet" onClose={onClose} aria-label="Edit todo">
      <form className="stack" onSubmit={save}>
        <input value={title} onChange={(e) => setTitle(e.target.value)} aria-label="Title" required maxLength={200} />
        <textarea value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Notes" aria-label="Notes" rows={3} />
        <div className="row wrap">
          <label className="field-date">
            <input type="date" value={date} min={addDays(today, -365)} onChange={(e) => setDate(e.target.value)} aria-label="Date" />
          </label>
          {!allDay && <input type="time" value={time} onChange={(e) => setTime(e.target.value)} aria-label="Time" />}
          <label className="row small">
            <input type="checkbox" checked={allDay} onChange={(e) => setAllDay(e.target.checked)} /> All day
          </label>
        </div>
        <select value={repeat} onChange={(e) => setRepeat(e.target.value)} aria-label="Repeat" disabled={!date}>
          {REPEATS.map(([k, label]) => (
            <option key={k} value={k}>
              {label}
            </option>
          ))}
        </select>
        {repeat === 'custom' && (
          <div className="row">
            <span>Every</span>
            <input type="number" min={1} max={99} value={every} onChange={(e) => setEvery(Math.max(1, Number(e.target.value)))} aria-label="Interval" className="narrow" />
            <select value={unit} onChange={(e) => setUnit(e.target.value)} aria-label="Unit">
              <option value="DAILY">days</option>
              <option value="WEEKLY">weeks</option>
              <option value="MONTHLY">months</option>
              <option value="YEARLY">years</option>
            </select>
          </div>
        )}
        {repeat !== 'none' && (
          <label className="row small">
            <input type="checkbox" checked={afterDone} onChange={(e) => setAfterDone(e.target.checked)} /> Count from when I finish it
          </label>
        )}
        <div className="row">
          <select value={list} onChange={(e) => setList(e.target.value)} aria-label="Section">
            {sections.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </select>
          <select value={priority} onChange={(e) => setPriority(e.target.value as Todo['priority'])} aria-label="Priority">
            <option value="low">Low</option>
            <option value="normal">Normal</option>
            <option value="high">High</option>
            <option value="urgent">Urgent (rings at night)</option>
          </select>
        </div>
        {date && (
          <fieldset className="remind">
            <legend className="small muted">Remind me</legend>
            {REMIND.map((m) => (
              <label key={m} className="row small">
                <input type="checkbox" checked={reminders.includes(m)} disabled={!reminders.includes(m) && reminders.length >= 3} onChange={(e) => setReminders(e.target.checked ? [...reminders, m] : reminders.filter((x) => x !== m))} />
                {offsetText(m)}
              </label>
            ))}
          </fieldset>
        )}
        {error && <p className="error small">{error}</p>}
        <div className="row">
          <button type="submit">Save</button>
          <button type="button" className="secondary" onClick={() => dialog.current?.close()}>
            Cancel
          </button>
          <span className="grow" />
          {confirmDelete ? (
            <button type="button" className="danger" onClick={() => void remove()}>
              Delete for good
            </button>
          ) : (
            <button type="button" className="link danger" onClick={() => setConfirmDelete(true)}>
              Delete
            </button>
          )}
        </div>
      </form>
    </dialog>
  );
}
