// Life → Calendar (5.3): Day / Week, источники без цвета — заливка (моё), штриховка (вуз), контур (Google и прочие),
// строка с чекбоксом (todo); свободные окна, пересечения, лист события, подписки (ссылка уходит на сервер и больше не видна).
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { freeSlots, type CalItem, type CalRange, type CalSource } from '@kityz/core';
import { api, useApi, useLive } from './api.ts';
import { QuickAdd, addDays, dayLabel, localDate, useWide } from './today.tsx';
import { LifeSwitch } from './life.tsx';

const HOUR = 44; // px на час шкалы
const VIEW_KEY = 'kityz.calendar.view';
const HIDE_KEY = 'kityz.calendar.hidden';
const store = {
  get: (k: string) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k: string, v: string) => {
    try {
      localStorage.setItem(k, v);
    } catch {}
  },
};
const mins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const monday = (date: string) => addDays(date, -((new Date(`${date}T12:00:00`).getDay() + 6) % 7));
const shortDay = (date: string) => new Date(`${date}T12:00:00`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric' });
const KIND_LABEL: Record<CalItem['sourceKind'], string> = { mine: 'Mine', uni: 'University', personal: 'Personal', other: 'Other', todo: 'Todo' };

export function Calendar({ date: initial }: { date?: string | undefined }) {
  const today = localDate(new Date());
  // #/calendar/week, #/calendar/day, #/calendar/2026-10-08 (день из полосы Schedule); иначе — вид, выбранный в прошлый раз
  const [view, setView] = useState<'day' | 'week'>(() => (initial === 'week' || (!initial && store.get(VIEW_KEY) === 'week') ? 'week' : 'day'));
  const [date, setDate] = useState(initial && /^\d{4}-\d{2}-\d{2}$/.test(initial) ? initial : today);
  const [hidden, setHidden] = useState<string[]>(() => JSON.parse(store.get(HIDE_KEY) ?? '[]') as string[]);
  const [open, setOpen] = useState<CalItem | null>(null);
  const [sources, setSources] = useState(false);
  const [jump, setJump] = useState(0);
  // телефон: легенда и подписки — за ⋯, строки ввода нет; событие — кнопкой + Event
  const wide = useWide();
  const [more, setMore] = useState(false);
  const [adding, setAdding] = useState(false);
  const from = view === 'day' ? date : monday(date);
  const to = view === 'day' ? date : addDays(from, 6);
  const { data, error, reload } = useApi<CalRange>(`/calendar/range?from=${from}&to=${to}`);
  useLive((d) => (d.type === 'calendar.updated' || d.type === 'todo.updated' || d.type === 'calendar.source.updated') && reload());

  const step = (n: number) => setDate((d) => addDays(d, view === 'day' ? n : 7 * n));
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input, textarea, select, dialog') || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
      step(e.key === 'ArrowLeft' ? -1 : 1);
    };
    addEventListener('keydown', on);
    return () => removeEventListener('keydown', on);
  });
  const pick = (v: 'day' | 'week') => (setView(v), store.set(VIEW_KEY, v));
  const toggle = (id: string) => {
    const next = hidden.includes(id) ? hidden.filter((x) => x !== id) : [...hidden, id];
    setHidden(next);
    store.set(HIDE_KEY, JSON.stringify(next));
  };
  const done = (t: CalItem) => void api(`/todos/${t.todoId}/complete`, { method: 'POST' }).then(reload, () => {});

  const days = view === 'day' ? [date] : Array.from({ length: 7 }, (_, k) => addDays(from, k));
  const items = data?.items.filter((i) => !hidden.includes(i.source)) ?? [];
  // месяц виден всегда: «Today · Thu 8 Oct», «5 Oct – 11 Oct 2026»
  const fmt = (d: string, o: Intl.DateTimeFormatOptions) => new Date(`${d}T12:00:00`).toLocaleDateString('en-GB', o);
  const full = fmt(date, { weekday: 'short', day: 'numeric', month: 'short' });
  const rel = dayLabel(date, today);
  const title = view === 'day' ? (rel === full ? full : `${rel} · ${full}`) : `${fmt(from, { day: 'numeric', month: 'short' })} – ${fmt(to, { day: 'numeric', month: 'short', year: 'numeric' })}`;

  return (
    <section className="calendar">
      <LifeSwitch at="calendar" />
      <header className="screen-head cal-head">
        <div className="row">
          <h1 className="grow">{title}</h1>
          <button className="secondary" onClick={() => setAdding(true)}>
            + Event
          </button>
          {wide ? (
            <button className="secondary" onClick={() => setSources(true)}>
              Calendars
            </button>
          ) : (
            <button className={`icon-btn task-opts${more ? ' on' : ''}`} aria-label="Calendars shown" aria-expanded={more} onClick={() => setMore(!more)}>
              ⋯
            </button>
          )}
        </div>
        <div className="row wrap cal-nav">
          <div className="segmented" role="radiogroup" aria-label="View">
            {(['day', 'week'] as const).map((v) => (
              <button key={v} role="radio" aria-checked={view === v} className={view === v ? 'on' : ''} onClick={() => pick(v)}>
                {v === 'day' ? 'Day' : 'Week'}
              </button>
            ))}
          </div>
          <button className="icon-btn" onClick={() => step(-1)} aria-label={view === 'day' ? 'Previous day' : 'Previous week'}>
            <Chevron d="m14 6-6 6 6 6" />
          </button>
          <button className="secondary" onClick={() => (setDate(today), setJump((j) => j + 1))} disabled={view === 'day' && date === today}>
            Today
          </button>
          <button className="icon-btn" onClick={() => step(1)} aria-label={view === 'day' ? 'Next day' : 'Next week'}>
            <Chevron d="m10 6 6 6-6 6" />
          </button>
        </div>
        {data && (wide || more) && <Legend sources={data.sources} hidden={hidden} onToggle={toggle} />}
        {!wide && more && (
          <button className="secondary" onClick={() => setSources(true)}>
            Manage calendars
          </button>
        )}
      </header>
      {wide && <QuickAdd onAdded={reload} mode="event" />}
      {error && <p className="error">{error}</p>}
      {data && <Grid days={days} items={items} all={data.items} range={data} today={today} jump={jump} onOpen={setOpen} onDone={done} />}
      {data && !data.sources.some((s) => s.kind !== 'mine' && s.kind !== 'todo') && (
        <p className="muted small">
          No subscriptions yet.{' '}
          <button className="link small" onClick={() => setSources(true)}>
            Add your university or Google calendar
          </button>
        </p>
      )}
      {open && <EventSheet item={open} onClose={() => setOpen(null)} onChanged={() => (setOpen(null), reload())} />}
      {sources && <SourcesSheet onClose={() => setSources(false)} />}
      {adding && <NewEventSheet date={date} onClose={() => setAdding(false)} onAdded={() => (setAdding(false), reload())} />}
    </section>
  );
}

function Swatch({ kind }: { kind: CalItem['sourceKind'] }) {
  return <i className={`swatch src-${kind}`} aria-hidden="true" />;
}

/** Легенда и фильтр источников: стиль блока вместо цвета. */
function Legend({ sources, hidden, onToggle }: { sources: CalRange['sources']; hidden: string[]; onToggle: (id: string) => void }) {
  return (
    <div className="chips cal-legend" aria-label="Calendars shown">
      {sources.map((s) => (
        <button key={s.id} type="button" className={`chip${hidden.includes(s.id) ? '' : ' on'}`} aria-pressed={!hidden.includes(s.id)} onClick={() => onToggle(s.id)}>
          <Swatch kind={s.kind} /> {s.name}
        </button>
      ))}
    </div>
  );
}

interface Placed {
  item: CalItem;
  top: number;
  height: number;
  lane: number;
  lanes: number;
}

/** Блоки дня по дорожкам: пересекающиеся — рядом, ширина по числу дорожек в своей группе. */
function place(events: CalItem[], date: string, wf: number, wt: number): Placed[] {
  const span = events
    .map((item) => {
      const s = item.startDate < date ? 0 : mins(item.startTime ?? '00:00');
      const e = item.endDate > date ? 1440 : mins(item.endTime ?? item.startTime ?? '00:00');
      return { item, s: Math.max(s, wf), e: Math.min(Math.max(e, s + 15), wt) };
    })
    .filter((x) => x.e > x.s)
    .sort((a, b) => a.s - b.s || b.e - a.e);
  const out: Placed[] = [];
  let group: (Placed & { e: number })[] = [];
  let groupEnd = -1;
  const flush = () => {
    const n = Math.max(1, ...group.map((g) => g.lane + 1));
    for (const g of group) out.push({ ...g, lanes: n });
    group = [];
  };
  for (const x of span) {
    if (x.s >= groupEnd) flush();
    const used = new Set(group.filter((g) => g.e > x.s).map((g) => g.lane));
    let lane = 0;
    while (used.has(lane)) lane++;
    group.push({ item: x.item, top: ((x.s - wf) / 60) * HOUR, height: Math.max(22, ((x.e - x.s) / 60) * HOUR), lane, lanes: 1, e: x.e });
    groupEnd = Math.max(groupEnd, x.e);
  }
  flush();
  return out;
}

function Grid({ days, items, all, range, today, jump, onOpen, onDone }: { days: string[]; items: CalItem[]; all: CalItem[]; range: CalRange; today: string; jump: number; onOpen: (i: CalItem) => void; onDone: (i: CalItem) => void }) {
  const wf = mins(range.workHours.from);
  const wt = mins(range.workHours.to);
  const height = ((wt - wf) / 60) * HOUR;
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(t);
  }, []);
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const scroller = useRef<HTMLDivElement>(null);
  // неделя на телефоне — 3 дня в окне: сегодня (или первый день) сразу на виду
  useEffect(() => {
    const el = scroller.current?.querySelector<HTMLElement>('.cal-day.is-today');
    if (el && days.length > 1) scroller.current!.scrollTo({ left: el.offsetLeft - scroller.current!.offsetLeft - 44, behavior: 'instant' as ScrollBehavior });
  }, [days[0], jump]);
  const hours = Array.from({ length: Math.ceil((wt - wf) / 60) }, (_, k) => wf + k * 60);
  const on = (date: string) => (i: CalItem) => i.startDate <= date && i.endDate >= date;

  return (
    <div className={`cal-grid${days.length > 1 ? ' week' : ''}`}>
      <div className="cal-days" ref={scroller}>
        <div className="cal-gutter" aria-hidden="true">
          <div className="cal-day-head" />
          <div className="cal-hours" style={{ height }}>
            {hours.map((h) => (
              <span key={h} style={{ top: ((h - wf) / 60) * HOUR }}>
                {hhmm(h)}
              </span>
            ))}
          </div>
        </div>
        {days.map((date) => {
          const mine = items.filter(on(date));
          const allDay = mine.filter((i) => i.allDay);
          const timed = mine.filter((i) => !i.allDay && i.kind === 'event');
          const todos = mine.filter((i) => i.kind === 'todo');
          const out = (i: CalItem) => i.kind === 'event' && !i.allDay && (i.endDate > date ? 1440 : mins(i.endTime ?? '00:00')) <= wf;
          const late = (i: CalItem) => i.kind === 'event' && !i.allDay && (i.startDate < date ? 0 : mins(i.startTime ?? '00:00')) >= wt;
          const free = freeSlots(all.filter(on(date)), date, range.workHours, 30, range.tz);
          return (
            <div key={date} className={`cal-day${date === today ? ' is-today' : ''}`}>
              <div className="cal-day-head">
                {days.length > 1 && <div className="cal-day-name">{shortDay(date)}</div>}
                {[...allDay, ...timed.filter((i) => out(i) || late(i))].map((i) => (
                  <Block key={i.id} item={i} onOpen={onOpen} compact />
                ))}
              </div>
              <div className="cal-col" style={{ height }}>
                {hours.map((h) => (
                  <i key={h} className="cal-line" style={{ top: ((h - wf) / 60) * HOUR }} />
                ))}
                {free.map((f) => {
                  const s = mins(f.start), e = mins(f.end);
                  return (
                    <span key={f.start} className="cal-free" style={{ top: ((s - wf) / 60) * HOUR, height: ((e - s) / 60) * HOUR }}>
                      Free {f.start}–{f.end}
                    </span>
                  );
                })}
                {place(timed.filter((i) => !out(i) && !late(i)), date, wf, wt).map((p) => (
                  <div key={p.item.id} className="cal-slot" style={{ top: p.top, height: p.height, left: `${(p.lane / p.lanes) * 100}%`, width: `${100 / p.lanes}%` }}>
                    <Block item={p.item} onOpen={onOpen} />
                  </div>
                ))}
                {todos.map((t) => {
                  const m = mins(t.startTime!);
                  if (m < wf || m >= wt) return null;
                  return (
                    <div key={t.id} className="cal-todo" style={{ top: ((m - wf) / 60) * HOUR }}>
                      <button className={`todo-check small${t.done ? ' on' : ''}`} onClick={() => onDone(t)} aria-label={`Done: ${t.title}`} />
                      <span className="ellipsis">
                        {t.startTime} {t.title}
                      </span>
                    </div>
                  );
                })}
                {date === today && nowMin >= wf && nowMin < wt && <i className="cal-now" style={{ top: ((nowMin - wf) / 60) * HOUR }} aria-hidden />}
              </div>
              {todos.filter((t) => mins(t.startTime!) < wf || mins(t.startTime!) >= wt).map((t) => (
                <div key={t.id} className="muted small">
                  <span className="ring" aria-hidden="true" /> {t.startTime} {t.title}
                </div>
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function Block({ item, onOpen, compact = false }: { item: CalItem; onOpen: (i: CalItem) => void; compact?: boolean }) {
  const when = item.allDay ? 'All day' : `${item.startTime}–${item.endTime}`;
  // до 50 минут блок ниже двух строк: название и время идут в одну
  const short = !compact && !item.allDay && mins(item.endTime ?? '00:00') - mins(item.startTime ?? '00:00') <= 50;
  return (
    <button
      className={`cal-ev src-${item.sourceKind}${item.busy ? '' : ' free-time'}${compact ? ' compact' : ''}${short ? ' short' : ''}`}
      onClick={() => onOpen(item)}
      title={item.overlaps ? `Overlaps with ${item.overlaps.join(', ')}` : undefined}
      aria-label={`${item.title}, ${when}${item.overlaps ? `, overlaps with ${item.overlaps.join(', ')}` : ''}`}
    >
      <span className="cal-ev-title">
        {item.overlaps && <span aria-hidden="true">⧉ </span>}
        {item.title}
        {item.createdBy === 'life' && <span className="chip-from small"> from Life</span>}
      </span>
      {!compact && <span className="cal-ev-meta small">{when}</span>}
      {!compact && !short && item.location && <span className="cal-ev-meta small ellipsis">{item.location}</span>}
    </button>
  );
}

/** Стрелка «назад / вперёд»: значок вместо символа, который шрифт ставит не по центру кнопки. */
const Chevron = ({ d }: { d: string }) => (
  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
);

function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);
  return (
    <dialog ref={ref} className="sheet" onClose={onClose} aria-label={title}>
      <div className="stack">
        <div className="row">
          <strong className="grow">{title}</strong>
          <button className="icon-btn" onClick={() => ref.current?.close()} aria-label="Close">
            ×
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}

/** Новое событие кнопкой: название, день, время (пусто — весь день); без конца — длительность по умолчанию. */
function NewEventSheet({ date, onClose, onAdded }: { date: string; onClose: () => void; onAdded: () => void }) {
  const [f, setF] = useState({ title: '', date, start: '', end: '' });
  const [error, setError] = useState<string | null>(null);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await api('/events', { method: 'POST', body: { title: f.title, start: { date: f.date, time: f.start || null }, end: f.start && f.end ? { date: f.date, time: f.end } : null } });
      onAdded();
    } catch (err) {
      setError((err as Error).message);
    }
  };
  return (
    <Sheet title="New event" onClose={onClose}>
      <form className="stack" onSubmit={save}>
        <input value={f.title} onChange={(x) => setF({ ...f, title: x.target.value })} placeholder="Title" aria-label="Title" maxLength={200} required autoFocus />
        <div className="row wrap">
          <input type="date" value={f.date} onChange={(x) => x.target.value && setF({ ...f, date: x.target.value })} aria-label="Date" required />
          <input type="time" value={f.start} onChange={(x) => setF({ ...f, start: x.target.value })} aria-label="Start (empty — all day)" />
          {f.start && (
            <>
              <span>–</span>
              <input type="time" value={f.end} onChange={(x) => setF({ ...f, end: x.target.value })} aria-label="End" />
            </>
          )}
        </div>
        {error && <p className="error small">{error}</p>}
        <button type="submit" disabled={!f.title.trim()}>
          Add event
        </button>
      </form>
    </Sheet>
  );
}

const REPEATS: [string, string | null][] = [['Does not repeat', null], ['Every day', 'FREQ=DAILY'], ['Every week', 'FREQ=WEEKLY'], ['Every month', 'FREQ=MONTHLY'], ['Every year', 'FREQ=YEARLY']];
const REMIND: [string, number][] = [['10 min', 10], ['30 min', 30], ['1 h', 60], ['1 day', 1440]];

interface EventFull {
  id: string;
  title: string;
  startDate: string;
  startTime: string | null;
  endDate: string;
  endTime: string | null;
  repeat: string | null;
  location: string;
  notes: string;
  reminders: { offsetMin: number | null }[];
}

/** Лист события: своё — правка; подписка — только напоминание и «скрыть». */
function EventSheet({ item, onClose, onChanged }: { item: CalItem; onClose: () => void; onChanged: () => void }) {
  const today = localDate(new Date());
  const when = `${dayLabel(item.startDate, today)}${item.allDay ? (item.endDate !== item.startDate ? ` – ${dayLabel(item.endDate, today)}` : ', all day') : ` ${item.startTime}–${item.endTime}`}`;
  return (
    <Sheet title={item.title} onClose={onClose}>
      <div className="muted small">
        {when} · <span className="row inline">{KIND_LABEL[item.sourceKind]}</span> {item.sourceKind !== 'mine' && `· ${item.sourceName}`}
      </div>
      {item.overlaps && <p className="small">⧉ Overlaps with {item.overlaps.join(', ')}</p>}
      {item.eventId ? <OwnEvent id={item.eventId} occurrence={item.occurrenceDate!} onChanged={onChanged} /> : <Subscribed item={item} onChanged={onChanged} />}
    </Sheet>
  );
}

function Subscribed({ item, onChanged }: { item: CalItem; onChanged: () => void }) {
  const [note, setNote] = useState<string | null>(null);
  const remind = async (off: number) => {
    const at = Date.parse(item.start) - off * 60_000;
    if (at <= Date.now()) return setNote('That time has already passed');
    await api('/reminders', { method: 'POST', body: { text: item.title, dueAt: new Date(at).toISOString() } });
    setNote(`Reminder set for ${new Date(at).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' })}`);
  };
  return (
    <>
      {item.location && <div>{item.location}</div>}
      {item.description && (
        <details>
          <summary className="small">Description</summary>
          <p className="cal-desc small">{item.description}</p>
        </details>
      )}
      {!item.busy && <p className="muted small">Shown as free time</p>}
      <div className="row wrap">
        <span className="small">Remind me</span>
        {REMIND.map(([l, m]) => (
          <button key={m} className="chip" onClick={() => void remind(m)}>
            {l} before
          </button>
        ))}
      </div>
      {note && <p className="muted small">{note}</p>}
      <button className="secondary" onClick={() => void api('/calendar/hidden', { method: 'POST', body: { sourceId: item.source, uid: item.uid } }).then(onChanged)}>
        Hide this event
      </button>
    </>
  );
}

function OwnEvent({ id, occurrence, onChanged }: { id: string; occurrence: string; onChanged: () => void }) {
  const { data: e } = useApi<EventFull>(`/events/${id}`);
  const [f, setF] = useState<EventFull | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<'one' | 'all' | null>(null);
  useEffect(() => void (e && setF(e)), [e]);
  if (!f) return <p className="muted small">Loading…</p>;
  const allDay = f.startTime === null;
  const reminders = f.reminders.map((r) => r.offsetMin ?? 0);
  const set = (p: Partial<EventFull>) => setF({ ...f, ...p });
  const save = async (ev: FormEvent) => {
    ev.preventDefault();
    try {
      await api(`/events/${id}`, {
        method: 'PATCH',
        body: { title: f.title, start: { date: f.startDate, time: f.startTime }, end: { date: f.endDate, time: allDay ? null : f.endTime }, repeat: f.repeat, location: f.location, notes: f.notes, reminders },
      });
      onChanged();
    } catch (err) {
      setError((err as Error).message);
    }
  };
  const remove = async (what: 'one' | 'all') => {
    if (confirm !== what) return setConfirm(what);
    await (what === 'one' ? api(`/events/${id}/skip`, { method: 'POST', body: { date: occurrence } }) : api(`/events/${id}`, { method: 'DELETE' }));
    onChanged();
  };
  return (
    <form className="stack" onSubmit={save}>
      <input value={f.title} onChange={(x) => set({ title: x.target.value })} aria-label="Title" maxLength={200} required />
      <label className="row small">
        <input type="checkbox" checked={allDay} onChange={(x) => set(x.target.checked ? { startTime: null, endTime: null } : { startTime: '09:00', endTime: '10:00', endDate: f.startDate })} /> All day
      </label>
      <div className="row wrap">
        <input type="date" value={f.startDate} onChange={(x) => x.target.value && set({ startDate: x.target.value, endDate: f.endDate < x.target.value ? x.target.value : f.endDate })} aria-label="Start date" />
        {!allDay && <input type="time" value={f.startTime ?? ''} onChange={(x) => x.target.value && set({ startTime: x.target.value })} aria-label="Start time" />}
        <span>–</span>
        <input type="date" value={f.endDate} min={f.startDate} onChange={(x) => x.target.value && set({ endDate: x.target.value })} aria-label="End date" />
        {!allDay && <input type="time" value={f.endTime ?? ''} onChange={(x) => x.target.value && set({ endTime: x.target.value })} aria-label="End time" />}
      </div>
      <select value={f.repeat ?? ''} onChange={(x) => set({ repeat: x.target.value || null })} aria-label="Repeat">
        {REPEATS.map(([l, r]) => (
          <option key={l} value={r ?? ''}>
            {l}
          </option>
        ))}
        {f.repeat && !REPEATS.some(([, r]) => r === f.repeat) && <option value={f.repeat}>Custom</option>}
      </select>
      <input value={f.location} onChange={(x) => set({ location: x.target.value })} placeholder="Location" aria-label="Location" maxLength={200} />
      <textarea value={f.notes} onChange={(x) => set({ notes: x.target.value })} placeholder="Notes" aria-label="Notes" rows={3} />
      <div className="row wrap">
        <span className="small">Remind</span>
        {REMIND.map(([l, m]) => (
          <button
            key={m}
            type="button"
            className={`chip${reminders.includes(m) ? ' on' : ''}`}
            aria-pressed={reminders.includes(m)}
            onClick={() => set({ reminders: (reminders.includes(m) ? reminders.filter((x) => x !== m) : [...reminders, m].slice(-3)).map((x) => ({ offsetMin: x })) })}
          >
            {l} before
          </button>
        ))}
      </div>
      {error && <p className="error small">{error}</p>}
      <button type="submit">Save</button>
      <div className="row wrap">
        {f.repeat && (
          <button type="button" className="danger small" onClick={() => void remove('one')}>
            {confirm === 'one' ? 'Tap again to delete this one' : 'Delete this occurrence'}
          </button>
        )}
        <button type="button" className="danger small" onClick={() => void remove('all')}>
          {confirm === 'all' ? 'Tap again to delete' : f.repeat ? 'Delete all' : 'Delete'}
        </button>
      </div>
    </form>
  );
}

const VIS: [CalSource['agentVisibility'], string][] = [['full', 'Titles and places'], ['busy', 'Only “busy”'], ['hidden', 'Nothing']];
const ago = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** Подписки: ссылка вставляется один раз и уходит на сервер (шифруется); показывается только подсказка. */
function SourcesSheet({ onClose }: { onClose: () => void }) {
  const { data, setData, reload } = useApi<CalSource[]>('/calendar/sources');
  useLive((d) => d.type === 'calendar.source.updated' && reload());
  const [form, setForm] = useState({ name: '', url: '', kind: 'uni' as CalSource['kind'], vis: '' as '' | CalSource['agentVisibility'] });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const add = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      const s = await api<CalSource>('/calendar/sources', { method: 'POST', body: { name: form.name, url: form.url, kind: form.kind, ...(form.vis && { agentVisibility: form.vis }) } });
      setMsg({ ok: true, text: `Found ${s.events} events${s.rangeFrom ? `, ${s.rangeFrom} … ${s.rangeTo}` : ''}` });
      setForm({ name: '', url: '', kind: 'uni', vis: '' });
      reload();
    } catch (err) {
      setMsg({ ok: false, text: (err as Error).message });
    }
    setBusy(false);
  };
  return (
    <Sheet title="Calendars" onClose={onClose}>
      <ul className="list cal-sources">
        {data?.map((s) => (
          <SourceRow key={s.id} s={s} onChanged={(v) => setData((l) => l && (v ? l.map((x) => (x.id === v.id ? v : x)) : l.filter((x) => x.id !== s.id)))} />
        ))}
        {data?.length === 0 && <li className="muted small">No calendars yet.</li>}
      </ul>
      <form className="stack card" onSubmit={add}>
        <strong>Add a calendar</strong>
        <p className="muted small">Google: Settings → your calendar → “Secret address in iCal format”. The link stays on the server; here you only see its last characters.</p>
        <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Name, like KLU or Google" aria-label="Name" maxLength={60} required />
        <input value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} placeholder="https://… or webcal://…" aria-label="iCal link" type="url" autoComplete="off" spellCheck={false} required />
        <div className="row wrap">
          <select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value as CalSource['kind'] })} aria-label="Type">
            <option value="uni">University</option>
            <option value="personal">Personal (Google)</option>
            <option value="other">Other</option>
          </select>
          <select value={form.vis} onChange={(e) => setForm({ ...form, vis: e.target.value as typeof form.vis })} aria-label="What agents see">
            <option value="">Agents see: {form.kind === 'uni' ? 'titles and places' : 'only “busy”'}</option>
            {VIS.map(([v, l]) => (
              <option key={v} value={v}>
                Agents see: {l.toLowerCase()}
              </option>
            ))}
          </select>
        </div>
        <button type="submit" disabled={busy}>
          {busy ? 'Loading…' : 'Add'}
        </button>
        {msg && <p className={msg.ok ? 'small' : 'error small'}>{msg.text}</p>}
      </form>
    </Sheet>
  );
}

function SourceRow({ s, onChanged }: { s: CalSource; onChanged: (v: CalSource | null) => void }) {
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [link, setLink] = useState<string | null>(null);
  const run = (p: Promise<CalSource | null>) => p.then((v) => (setError(null), onChanged(v)), (e: Error) => setError(e.message));
  const patch = (body: object) => run(api<CalSource>(`/calendar/sources/${s.id}`, { method: 'PATCH', body }));
  return (
    <li className="stack cal-source">
      <div className="row">
        <Swatch kind={s.kind} />
        <strong className="grow">{s.name}</strong>
        <span className="muted small">{s.urlHint}</span>
      </div>
      <div className="muted small">
        {s.lastError ? `Error: ${s.lastError}${s.errorCount > 1 ? ` (${s.errorCount} tries)` : ''}` : s.lastOkAt ? `Updated ${ago(s.lastOkAt)}` : 'Not loaded yet'}
        {` · ${s.events} events`}
        {s.rangeFrom && ` · ${s.rangeFrom} … ${s.rangeTo}`}
      </div>
      {s.warning && <div className="small">{s.warning}</div>}
      <div className="row wrap">
        <select value={s.agentVisibility} onChange={(e) => void patch({ agentVisibility: e.target.value })} aria-label={`What agents see from ${s.name}`}>
          {VIS.map(([v, l]) => (
            <option key={v} value={v}>
              Agents: {l}
            </option>
          ))}
        </select>
        <select value={s.defaultReminderMin ?? ''} onChange={(e) => void patch({ defaultReminderMin: e.target.value === '' ? null : Number(e.target.value) })} aria-label={`Reminder before each event of ${s.name}`}>
          <option value="">No reminders</option>
          {[10, 15, 30, 60].map((m) => (
            <option key={m} value={m}>
              Remind {m} min before each
            </option>
          ))}
        </select>
        <label className="row small">
          <input type="checkbox" checked={s.enabled} onChange={(e) => void patch({ enabled: e.target.checked })} /> Shown
        </label>
      </div>
      <div className="row wrap">
        <button className="small secondary" onClick={() => void run(api<CalSource>(`/calendar/sources/${s.id}/refresh`, { method: 'POST' }))}>
          Refresh
        </button>
        <button className="small secondary" onClick={() => setLink(link === null ? '' : null)}>
          Replace link
        </button>
        <button className="small danger" onClick={() => (confirm ? void run(api(`/calendar/sources/${s.id}`, { method: 'DELETE' }).then(() => null)) : setConfirm(true))}>
          {confirm ? 'Tap again to remove' : 'Remove'}
        </button>
      </div>
      {link !== null && (
        <form className="row" onSubmit={(e) => (e.preventDefault(), void patch({ url: link }).then(() => setLink(null)))}>
          <input value={link} onChange={(e) => setLink(e.target.value)} placeholder="New https:// or webcal:// link" aria-label="New link" type="url" autoComplete="off" spellCheck={false} required />
          <button type="submit" className="small">
            Save
          </button>
        </form>
      )}
      {error && <p className="error small">{error}</p>}
    </li>
  );
}
