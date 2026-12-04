// Виджеты Home сверх очереди агентов: Today, Weather (интеграция), Learn, Money. Каждый грузит свои данные сам,
// поэтому выключенный в раскладке виджет ничего не запрашивает.
import type { ReactNode } from 'react';
import type { CalRange, TodayView } from '@kityz/core';
import { useApi, useLive } from './api.ts';

/** Панель Home: заголовок, счётчик (лаймовый — только у очереди, которая ждёт действия), ссылка на полный экран. */
export function Panel({ title, count, act, sub, link, className = '', children }: { title: string; count?: number; act?: boolean; sub?: string | undefined; link?: [href: string, label: string]; className?: string; children: ReactNode }) {
  return (
    <section className={`panel home-panel ${className}`}>
      <header className="panel-head">
        <h2>{title}</h2>
        {count !== undefined && <span className={`panel-count${act && count ? ' act' : ''}`}>{count}</span>}
        {sub && <span className="muted small">{sub}</span>}
        {link && (
          <a className="panel-link small" href={link[0]}>
            {link[1]}
          </a>
        )}
      </header>
      {children}
    </section>
  );
}

const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const minutesTo = (iso: string) => Math.round((Date.parse(iso) - Date.now()) / 60_000);
const inWords = (min: number) => (min < 1 ? 'now' : min < 60 ? `in ${min} min` : `in ${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''}`);

/** Today: что дальше по календарю и что сделать сегодня. */
export function TodayWidget() {
  const today = localDate();
  const cal = useApi<CalRange>(`/calendar/range?from=${today}&to=${today}`);
  const todos = useApi<TodayView>('/todos');
  useLive((d) => {
    if (d.type === 'calendar.updated') cal.reload();
    if (d.type === 'todo.updated') todos.reload();
  });
  const events = (cal.data?.items ?? []).filter((i) => i.kind === 'event' && !i.allDay && Date.parse(i.end) > Date.now());
  const next = events[0];
  const due = [...(todos.data?.overdue ?? []), ...(todos.data?.todayItems ?? [])];
  const overdue = todos.data?.overdue.length ?? 0;
  return (
    <Panel title="Today" link={['#/reminders', 'Tasks']}>
      {next ? (
        <a className="w-next" href={`#/calendar/${today}`}>
          <span className="w-next-when">{Date.parse(next.start) <= Date.now() ? 'now' : inWords(minutesTo(next.start))}</span>
          <span className="w-next-what ellipsis">
            <strong>{next.startTime}</strong> {next.title}
          </span>
          {events.length > 1 && <span className="muted small">then {events.length - 1} more</span>}
        </a>
      ) : (
        cal.data && <p className="muted small">Nothing else in the calendar today.</p>
      )}
      {todos.data && (
        <ul className="w-todos">
          {due.slice(0, 4).map((t) => (
            <li key={t.id} className={t.due && t.due.date < today ? 'late' : ''}>
              <span className="w-dot" aria-hidden="true" />
              <span className="grow ellipsis">{t.title}</span>
              {t.due?.time && <span className="muted small">{t.due.time}</span>}
            </li>
          ))}
          {due.length === 0 && <li className="muted">No tasks for today.</li>}
          {due.length > 4 && (
            <li className="muted small">
              +{due.length - 4} more{overdue ? ` · ${overdue} overdue` : ''}
            </li>
          )}
        </ul>
      )}
    </Panel>
  );
}

interface WeatherData {
  place: string;
  now: { temp: number; feels: number; word: string };
  today: { min: number; max: number; rain: string[]; wind: number | null; sunset: string };
  tomorrow: { min: number; max: number; word: string } | null;
  hours: { time: string; temp: number; rain: number; word: string }[];
}
type WidgetAnswer<T> = { ok: true; data: T; at: string } | { ok: false; missing?: string; error?: string };

/** Ответ интеграции, которой чего-то не хватает: что сделать и куда нажать. */
export function NotReady({ r, fix }: { r: { missing?: string; error?: string }; fix?: [href: string, label: string] }) {
  return (
    <p className="muted small w-notready">
      {r.missing ?? `Could not load: ${r.error}`}
      {r.missing && fix && (
        <>
          {' '}
          <a href={fix[0]}>{fix[1]}</a>
        </>
      )}
    </p>
  );
}

/** Weather: сейчас, следующие часы полоской, дождь и завтра одной строкой. */
export function WeatherWidget() {
  const { data: r } = useApi<WidgetAnswer<WeatherData>>('/integrations/weather/widget');
  const w = r?.ok ? r.data : null;
  return (
    <Panel title="Weather" sub={w?.place}>
      {r && !r.ok && <NotReady r={r} fix={r.missing?.includes('Integrations') ? ['#/system/integrations', 'Open'] : ['#/brief', 'Open Brief']} />}
      {w && (
        <div className="w-weather">
          <div className="w-weather-now">
            <span className="w-temp">{w.now.temp}°</span>
            <span className="grow">
              <span className="w-word">{w.now.word}</span>
              <span className="muted small">
                feels {w.now.feels}° · {w.today.min}°…{w.today.max}°
              </span>
            </span>
          </div>
          {w.hours.length > 0 && (
            <ol className="w-hours" aria-label="Next hours">
              {w.hours.map((h) => (
                <li key={h.time} title={h.word}>
                  <span className="muted small">{h.time.slice(0, 2)}</span>
                  <strong>{h.temp}°</strong>
                  <span className={`small w-rain${h.rain >= 50 ? ' wet' : ''}`}>{h.rain >= 20 ? `${h.rain}%` : ''}</span>
                </li>
              ))}
            </ol>
          )}
          <p className="muted small w-weather-line">
            {w.today.rain.length ? `Rain ${w.today.rain.join(', ')}` : 'No rain expected today'}
            {w.today.wind ? ` · wind ${Math.round(w.today.wind)} km/h` : ''}
            {w.tomorrow ? ` · tomorrow ${w.tomorrow.min}°…${w.tomorrow.max}°, ${w.tomorrow.word}` : ''}
          </p>
        </div>
      )}
    </Panel>
  );
}

/** Learn: сколько ждёт сегодня и кнопка в сессию; неделя одной строкой. */
export function LearnWidget() {
  const { data: w } = useApi<{ due: number; fresh: number; total: number }>('/learn/waiting');
  const { data: week } = useApi<{ answers: number; days: number; recall: number | null }>('/learn/week');
  return (
    <Panel title="Learn" link={['#/learn', 'Learn']}>
      <div className="w-learn">
        {w && w.total > 0 ? (
          <>
            <span className="w-big">
              {w.total} <span className="muted small">cards · ~{Math.max(1, Math.round(w.total * 0.6))} min</span>
            </span>
            <a className="button w-go" href="#/learn">
              Start
            </a>
          </>
        ) : (
          w && <span className="muted">Nothing to review now.</span>
        )}
      </div>
      {week && week.answers > 0 && (
        <p className="muted small">
          This week: {week.days} of 7 days{week.recall !== null ? ` · ${week.recall}% remembered` : ''}
        </p>
      )}
    </Panel>
  );
}

interface MoneyWeek {
  daysLeft: number;
  categories: { id: string; label: string; spent: number; limit: number | null }[];
  spent: number;
  limit: number | null;
}
const eur = (c: number) => `${Math.round(c / 100)} €`;

/** Money: неделя против лимита одной полосой и категория, которая вышла за лимит. */
export function MoneyWidget() {
  const { data: m, error } = useApi<MoneyWeek>('/money/week');
  const over = m?.categories.filter((c) => c.limit !== null && c.spent > c.limit) ?? [];
  const share = m?.limit ? Math.min(100, Math.round((m.spent / m.limit) * 100)) : 0;
  return (
    <Panel title="Money" sub={m ? `${m.daysLeft} day${m.daysLeft === 1 ? '' : 's'} left in the week` : undefined} link={['#/money', 'Money']}>
      {error && <p className="muted small">Money is not available.</p>}
      {m && (
        <>
          <div className="w-money">
            <span className="w-big">{eur(m.spent)}</span>
            {m.limit !== null && <span className="muted small">of {eur(m.limit)}</span>}
          </div>
          {m.limit !== null && (
            <span className={`meter${m.spent > m.limit ? ' warn' : ''}`} role="img" aria-label={`${share}% of the weekly limit`}>
              <span style={{ width: `${share}%` }} />
            </span>
          )}
          {over.length > 0 && <p className="small warn">Over: {over.map((c) => `${c.label} +${eur(c.spent - c.limit!)}`).join(' · ')}</p>}
        </>
      )}
    </Panel>
  );
}
