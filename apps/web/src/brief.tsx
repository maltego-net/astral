// Бриф (5.5): карточка в Today (сворачивается до завтра) и Life → Brief — история за 14 дней, Regenerate, Copy as text,
// настройки времени, языка, города и отпуска. Данные собирает сервер; здесь только показ.
import { useEffect, useState, type ReactNode } from 'react';
import type { BriefData, MorningData, Weather, WeeklyData } from '@kityz/orchestrator/brief';
import type { BriefRow } from '@kityz/orchestrator/db';
import { api, useApi, useLive, type ApiError } from './api.ts';
import { LifeSwitch } from './life.tsx';

/** «in 3 days» от даты брифа — как dueIn в brief/text.ts. */
const dueIn = (date: string, from: string) => {
  const n = Math.round((Date.parse(`${date}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);
  return n < 0 ? 'overdue' : n === 0 ? 'today' : n === 1 ? 'tomorrow' : `in ${n} days`;
};

interface Settings {
  weekday: string;
  weekend: string;
  lang: 'en' | 'ru' | 'de';
  location: { name: string; lat: number; lon: number } | null;
  templateOnly: boolean;
  pauseUntil: string | null;
  weeklyTime: string;
}

const pad = (n: number) => String(n).padStart(2, '0');
const localDate = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const dayTitle = (date: string) => new Date(`${date}T12:00:00`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
const KEY = 'kityz.brief.collapsed';
const collapsedOn = () => {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
};

/** Пиктограмма без цвета (текстовый вариант символа). */
const range = (e: { start: string | null; end: string | null; allDay: boolean }) => (e.allDay ? 'All day' : e.end && e.end !== e.start ? `${e.start}–${e.end}` : (e.start ?? ''));

function WeatherRow({ w }: { w: Weather }) {
  const t = w.today;
  return (
    <div className="brief-weather">
      <div className="grow">
        <div>
          <b>
            {Math.round(t.min)}–{Math.round(t.max)}°
          </b>{' '}
          {t.word}, feels {Math.round(t.feelsMin)}–{Math.round(t.feelsMax)}° · {w.place}
        </div>
        <div className="muted small">
          {[t.rain.length && `Rain ${t.rain.join(', ')}`, t.wind !== null && `Wind ${Math.round(t.wind)} km/h`, `Sun ${t.sunrise}–${t.sunset}`, w.tomorrow && `Tomorrow ${Math.round(w.tomorrow.min)}–${Math.round(w.tomorrow.max)}°, ${w.tomorrow.word}`]
            .filter(Boolean)
            .join(' · ')}
        </div>
      </div>
    </div>
  );
}

function Block({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="brief-block">
      <h3>{title}</h3>
      {children}
    </div>
  );
}
const Unavailable = ({ what }: { what: string }) => <p className="muted small">{what} unavailable</p>;

function MorningBody({ d }: { d: MorningData }) {
  const events = d.schedule.ok ? d.schedule.data.events : [];
  const sys = d.system.ok ? [...d.system.data.engines.filter((e) => e.state !== 'ok').map((e) => `${e.engine}: ${e.state}`), ...(d.system.data.runnersOnline.length ? [] : ['No machine is online — agents cannot run']), ...d.system.data.calendarErrors.map((c) => `${c.name}: ${c.error}`)] : ['System status unavailable'];
  return (
    <>
      {d.weather.ok ? <WeatherRow w={d.weather.data} /> : <Unavailable what="Weather" />}
      <Block title="Schedule">
        {!d.schedule.ok ? (
          <Unavailable what="Schedule" />
        ) : events.length ? (
          <ul className="brief-list">
            {events.map((e, i) => (
              <li key={i}>
                <span className="brief-time">{range(e)}</span>
                <span className="grow">{e.title}</span>
              </li>
            ))}
            {d.schedule.data.free.map((f) => (
              <li key={`free-${f.start}`} className="muted">
                <span className="brief-time">{f.start}–{f.end}</span>
                <span className="grow">Free</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted small">Nothing on the calendar.</p>
        )}
      </Block>
      <Block title="Tasks">
        {!d.todos.ok ? (
          <Unavailable what="Tasks" />
        ) : d.todos.data.overdue.length || d.todos.data.today.length ? (
          <ul className="brief-list">
            {d.todos.data.overdue.map((t) => (
              <li key={t.id}>
                <span className="brief-time bad">overdue</span>
                <a className="grow" href="#/reminders">
                  {t.title}
                </a>
              </li>
            ))}
            {d.todos.data.today.map((t) => (
              <li key={t.id}>
                <span className="brief-time">{t.time ?? 'today'}</span>
                <a className="grow" href="#/reminders">
                  {t.title}
                </a>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted small">Nothing due today.</p>
        )}
        {d.reminders.ok && d.reminders.data.length > 0 && <p className="muted small">Reminders: {d.reminders.data.map((r) => `${r.time} ${r.text}`).join(' · ')}</p>}
      </Block>
      {d.money && (
        <Block title="Money">
          <a href="#/money" className="small">
            {d.money.line}
          </a>
        </Block>
      )}
      {(!d.deadlines.ok || d.deadlines.data.length > 0) && (
        <Block title="Deadlines">
          {d.deadlines.ok ? (
            <ul className="brief-list">
              {d.deadlines.data.map((x, i) => (
                <li key={i}>
                  <span className="brief-time">{dayTitle(x.date)}</span>
                  <span className="grow">
                    {x.title}
                    {x.source !== 'todo' && <span className="muted small"> · {dueIn(x.date, d.date)} ({x.source})</span>}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <Unavailable what="Deadlines" />
          )}
        </Block>
      )}
      <Block title="Overnight">
        {!d.overnight.ok ? (
          <Unavailable what="Overnight" />
        ) : (
          <ul className="brief-list">
            <li>
              <span className="grow">
                Agents: {d.overnight.data.done.length} done, {d.overnight.data.failed.length} failed
                {d.overnight.data.strong.length > 0 && ` · strong: ${[...new Set(d.overnight.data.strong.map((s) => s.agent))].join(', ')}`}
              </span>
            </li>
            {d.overnight.data.failed.map((j) => (
              <li key={j.jobId}>
                <a className="grow" href={`#/jobs/${j.jobId}`}>
                  {j.agent} failed: {j.title}
                </a>
              </li>
            ))}
            {d.overnight.data.approvals.map((a) => (
              <li key={a.id}>
                <a className="grow" href={`#/approvals/${a.id}`}>
                  {a.agent} asks: {a.text}
                </a>
              </li>
            ))}
            {d.overnight.data.findings.map((f, i) => (
              <li key={i}>
                <span className="grow">
                  {f.agent} · {f.severity}: {f.title}
                </span>
              </li>
            ))}
            {d.overnight.data.vaultConflicts.map((c, i) => (
              <li key={`v${i}`} className="muted">
                {c}
              </li>
            ))}
          </ul>
        )}
      </Block>
      {sys.length > 0 && (
        <Block title="System">
          <ul className="brief-list">
            {sys.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ul>
        </Block>
      )}
    </>
  );
}

function WeeklyBody({ w }: { w: WeeklyData }) {
  return (
    <ul className="brief-list">
      <li>Tasks done: {w.todosDone} ({w.carried} carried over, {w.overdue} overdue)</li>
      <li>
        Lectures: {w.lectures} · meetings: {w.meetings}
      </li>
      <li>
        Agents: {w.agents.done} done, {w.agents.strong.length} strong{w.agents.strong.length ? ` (${w.agents.strong.join(', ')})` : ''}, {w.agents.failed} failed
      </li>
      <li>Approvals: {w.approvals}</li>
      {w.inbox !== null && <li>Inbox: {w.inbox} notes to sort</li>}
      <li>
        Next week: {w.next.events} events{w.next.deadlines.length ? ` · ${w.next.deadlines.join('; ')}` : ''}
      </li>
      <li>
        <a href={`#/notes/${encodeURIComponent(`Journal/Weekly Reviews/${w.week} Review.md`)}`}>Open in Notes</a>
      </li>
    </ul>
  );
}

export function BriefView({ row, actions }: { row: BriefRow; actions?: ReactNode }) {
  const d = row.data as BriefData;
  return (
    <article className="card brief">
      <header className="brief-head">
        <h2>{d.kind === 'weekly' ? `Weekly review ${d.week}` : `Morning brief · ${dayTitle(row.date)}`}</h2>
        {actions}
      </header>
      <p className="brief-intro">{row.intro}</p>
      {d.kind === 'weekly' ? <WeeklyBody w={d} /> : <MorningBody d={d} />}
      <p className="muted small">
        {row.introSource === 'model' ? 'Intro by Life' : 'Intro from the template'}
        {row.journalStatus === 'written' ? ' · saved to Journal' : row.journalStatus ? ` · Journal ${row.journalStatus.replace('skipped:', 'skipped: ')}` : ''}
      </p>
    </article>
  );
}

/** Карточка в Today: сегодняшний бриф (свернуть до завтра) или «Brief me now». */
export function BriefCard() {
  const today = localDate();
  const { data, error, reload, setData } = useApi<BriefRow>(`/briefs/${today}`);
  const [collapsed, setCollapsed] = useState(() => collapsedOn() === today);
  const [busy, setBusy] = useState(false);
  useLive((d) => d.type === 'brief.updated' && (d.data as BriefRow | null)?.date === today && (d.data as BriefRow).kind === 'morning' && setData(d.data as BriefRow));
  const now = async () => {
    setBusy(true);
    try {
      setData(await api<BriefRow>('/briefs', { method: 'POST', body: { date: today } }));
    } catch {
      reload();
    } finally {
      setBusy(false);
    }
  };
  const collapse = (v: boolean) => {
    setCollapsed(v);
    try {
      if (v) localStorage.setItem(KEY, today);
      else localStorage.removeItem(KEY);
    } catch {}
  };
  if (!data)
    return (
      <div className="brief-empty">
        <span className="muted small">{error && !/No brief/.test(error) ? error : 'No brief yet today.'}</span>
        <button className="secondary small" disabled={busy} onClick={() => void now()}>
          {busy ? 'Collecting…' : 'Brief me now'}
        </button>
        <a className="small" href="#/brief">
          History
        </a>
      </div>
    );
  if (collapsed)
    return (
      <button className="brief-collapsed" onClick={() => collapse(false)}>
        <span className="grow ellipsis">{data.intro}</span> <span className="muted small">Show</span>
      </button>
    );
  return (
    <BriefView
      row={data}
      actions={
        <span className="brief-actions">
          <a className="small" href="#/brief">
            History
          </a>
          <button className="link small" onClick={() => collapse(true)}>
            Hide until tomorrow
          </button>
        </span>
      }
    />
  );
}

/** Life → Brief: история 14 дней, конкретный день, настройки. */
export function BriefScreen({ date, kind }: { date?: string | undefined; kind?: string | undefined }) {
  const list = useApi<BriefRow[]>('/briefs?days=14');
  useLive((d) => d.type === 'brief.updated' && list.reload());
  const [busy, setBusy] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const rows = list.data ?? [];
  const selected = date ? rows.filter((r) => r.date === date && (kind === 'weekly' ? r.kind === 'weekly' : r.kind === 'morning')) : rows.slice(0, 1);
  const regen = async (r: BriefRow, mode: 'model' | 'template') => {
    setBusy(`${r.date}${r.kind}${mode}`);
    setError(null);
    try {
      await api('/briefs', { method: 'POST', body: { date: r.date, kind: r.kind, mode } });
      list.reload();
    } catch (e) {
      setError((e as ApiError).message);
    } finally {
      setBusy(null);
    }
  };
  const copy = async (r: BriefRow) => {
    try {
      await navigator.clipboard.writeText(r.textMd);
      setCopied(r.date + r.kind);
      setTimeout(() => setCopied(null), 2000);
    } catch {
      setError('Copy is not allowed here');
    }
  };
  return (
    <section className="brief-screen">
      <LifeSwitch at="brief" />
      <header className="screen-head">
        <h1>Brief</h1>
        <button className="primary" disabled={!!busy} onClick={() => void api('/briefs', { method: 'POST', body: {} }).then(list.reload, (e: Error) => setError(e.message))}>
          Brief me now
        </button>
      </header>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {selected.map((r) => (
        <BriefView
          key={r.date + r.kind}
          row={r}
          actions={
            <span className="brief-actions">
              <button className="link small" disabled={!!busy} onClick={() => void regen(r, 'model')}>
                {busy === `${r.date}${r.kind}model` ? 'Asking Life…' : 'Regenerate'}
              </button>
              <button className="link small" disabled={!!busy} onClick={() => void regen(r, 'template')}>
                Template
              </button>
              <button className="link small" onClick={() => void copy(r)}>
                {copied === r.date + r.kind ? 'Copied' : 'Copy as text'}
              </button>
            </span>
          }
        />
      ))}
      {!rows.length && list.data && <p className="muted">No briefs yet. The first one comes at the time below, or tap “Brief me now”.</p>}
      {rows.length > 0 && (
        <>
          <h2 className="brief-sub">Last 14 days</h2>
          <ul className="brief-history">
            {rows.map((r) => (
              <li key={r.date + r.kind}>
                <a href={`#/brief/${r.date}${r.kind === 'weekly' ? '/weekly' : ''}`} aria-current={selected.includes(r) ? 'true' : undefined}>
                  <span className="brief-time">{r.kind === 'weekly' ? 'Week' : dayTitle(r.date)}</span>
                  <span className="grow ellipsis">{r.intro}</span>
                </a>
              </li>
            ))}
          </ul>
        </>
      )}
      <BriefSettings />
    </section>
  );
}

function BriefSettings() {
  const { data, setData } = useApi<Settings>('/brief/settings');
  const [city, setCity] = useState('');
  const [hits, setHits] = useState<NonNullable<Settings['location']>[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (city.trim().length < 2) return setHits([]);
    const t = setTimeout(() => void api<NonNullable<Settings['location']>[]>(`/brief/geocode?q=${encodeURIComponent(city.trim())}`).then(setHits, (e: Error) => setError(e.message)), 350);
    return () => clearTimeout(t);
  }, [city]);
  if (!data) return null;
  const save = (patch: Partial<Settings>) =>
    void api<Settings>('/brief/settings', { method: 'PUT', body: patch }).then(
      (s) => (setData(s), setError(null)),
      (e: Error) => setError(e.message),
    );
  return (
    <section className="card brief-settings" aria-label="Brief settings">
      <h2>Settings</h2>
      <div className="brief-grid">
        <label>
          <span className="muted small">Weekdays</span>
          <input type="time" value={data.weekday} onChange={(e) => e.target.value && save({ weekday: e.target.value })} />
        </label>
        <label>
          <span className="muted small">Weekends</span>
          <input type="time" value={data.weekend} onChange={(e) => e.target.value && save({ weekend: e.target.value })} />
        </label>
        <label>
          <span className="muted small">Weekly review (Sunday)</span>
          <input type="time" value={data.weeklyTime} onChange={(e) => e.target.value && save({ weeklyTime: e.target.value })} />
        </label>
        <label>
          <span className="muted small">Intro language</span>
          <select value={data.lang} onChange={(e) => save({ lang: e.target.value as Settings['lang'] })}>
            <option value="en">English</option>
            <option value="ru">Russian</option>
            <option value="de">German</option>
          </select>
        </label>
        <label>
          <span className="muted small">Pause briefs until</span>
          <input type="date" value={data.pauseUntil ?? ''} onChange={(e) => save({ pauseUntil: e.target.value || null })} />
        </label>
        <label className="brief-check">
          <input type="checkbox" checked={data.templateOnly} onChange={(e) => save({ templateOnly: e.target.checked })} />
          <span>Template only — no model for the intro</span>
        </label>
      </div>
      <label className="brief-city">
        <span className="muted small">{data.location ? `Weather for ${data.location.name}` : 'No city yet — weather is off'}</span>
        <input value={city} placeholder="Search a city" onChange={(e) => setCity(e.target.value)} />
      </label>
      {hits.length > 0 && (
        <ul className="brief-history">
          {hits.map((h) => (
            <li key={`${h.lat},${h.lon}`}>
              <button className="link" onClick={() => (save({ location: h }), setCity(''), setHits([]))}>
                {h.name}
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && <p className="error small">{error}</p>}
    </section>
  );
}
