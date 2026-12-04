// System → Activity (6.5): за 10 секунд — всё ли в порядке с сервером, кто сколько работал, почему вчера всё стояло,
// сколько до лимита, как я иду по бюджету, что делал робот-браузер. Данные — daily_stats оркестратора (+ сегодня на лету).
// Графики — свои маленькие SVG/CSS, монохром 4.1: статусы различаются штриховкой и прозрачностью, не цветом.
import { useEffect, useState, type ReactNode } from 'react';
import { parseDim } from '@kityz/core';
import type { ActivityService, ActivityView } from '@kityz/orchestrator/activity';
import { api, getToken, useApi, useLive, type EngineView } from './api.ts';
import { hhmm } from './agentState.ts';
import { Entity } from './entities/Entity.tsx';

type Health = ReturnType<ActivityService['healthView']>;
type Engines = ReturnType<ActivityService['enginesView']>;
type Money = NonNullable<ReturnType<ActivityService['moneyView']>>;
type Stalled = ReturnType<ActivityService['stalled']>;
type Alert = Health['alerts'][number];
type View = ActivityView & { engines: Engines; money: Money | null };
type Period = 'today' | '7d' | '30d' | '90d';

const PERIODS: Period[] = ['today', '7d', '30d', '90d'];
const ENGINE = { claude: 'Claude', codex: 'Codex' } as Record<string, string>;
const STATE_TEXT = { ok: 'ok', low: 'limit is close', exhausted: 'at limit' } as Record<string, string>;
const STATE_TONE = { ok: 'ok', low: 'wait', exhausted: 'sleep' } as Record<string, string>;
const WAIT_TEXT: Record<string, string> = { machine_offline: 'machine offline', engine_busy: 'slot busy', engine_exhausted: 'engine at limit', paused: 'paused', daily_cap: 'daily cap', folder_busy: 'folder busy' };
const STATUSES = ['done', 'failed', 'limit', 'cancelled'] as const;
const SECTIONS = ['health', 'team', 'stalled', 'engines', 'tasks', 'money', 'browser', 'pushes'] as const;
type Section = (typeof SECTIONS)[number];

// ---------------- форматирование ----------------

const n = (x: number | undefined | null) => (x ?? 0).toLocaleString('en-GB', { maximumFractionDigits: 1 });
const mins = (m: number | undefined) => (!m ? '0 min' : m >= 90 ? `${(m / 60).toFixed(1)} h` : `${Math.round(m)} min`);
const eur = (c: number | null | undefined) => `€${((c ?? 0) / 100).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const bytes = (b: number | null | undefined) => (b === null || b === undefined ? '—' : b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b >= 1e6 ? `${(b / 1e6).toFixed(1)} MB` : `${Math.round(b / 1e3)} KB`);
function ago(iso: string | null | undefined): string {
  if (!iso) return '—';
  const m = (Date.now() - Date.parse(iso)) / 60_000;
  return m < 1 ? 'just now' : m < 90 ? `${Math.round(m)} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
}
const dayLabel = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
const sumOf = (o: Record<string, number> | undefined, f: (d: Record<string, string>) => boolean = () => true) => Object.entries(o ?? {}).filter(([k]) => f(parseDim(k))).reduce((a, [, v]) => a + v, 0);
function by(o: Record<string, number> | undefined, key: string): [string, number][] {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(o ?? {})) {
    const x = parseDim(k)[key] ?? '';
    out[x] = (out[x] ?? 0) + v;
  }
  return Object.entries(out).sort((a, b) => b[1] - a[1]);
}
const yesterday = () => new Date(Date.now() - 86_400_000).toLocaleDateString('en-CA');

// ---------------- графики ----------------

/** Спарклайн: линия по значениям, без осей. */
export function Spark({ values, label }: { values: number[]; label: string }) {
  if (values.length < 2) return null;
  const max = Math.max(...values);
  const min = Math.min(...values);
  const pts = values.map((v, i) => `${(i / (values.length - 1)) * 100},${28 - ((v - min) / (max - min || 1)) * 26}`).join(' ');
  return (
    <svg className="spark" viewBox="0 0 100 30" preserveAspectRatio="none" role="img" aria-label={label}>
      <polyline points={pts} fill="none" stroke="currentColor" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/** Столбики по дням; тап — подпись со значением; `limit` — пунктир. */
export function Bars({ values, labels, fmt = n, limit, label }: { values: number[]; labels: string[]; fmt?: (v: number) => string; limit?: number | null; label: string }) {
  const [pick, setPick] = useState<number | null>(null);
  const max = Math.max(1, ...values, limit ?? 0);
  const w = 100 / Math.max(1, values.length);
  return (
    <div className="chart">
      <svg viewBox="0 0 100 40" preserveAspectRatio="none" role="img" aria-label={label}>
        {values.map((v, i) => (
          <rect key={i} x={i * w + w * 0.12} width={w * 0.76} y={40 - (v / max) * 40} height={(v / max) * 40} className={pick === i ? 'bar picked' : 'bar'} onClick={() => setPick(pick === i ? null : i)}>
            <title>{`${labels[i]}: ${fmt(v)}`}</title>
          </rect>
        ))}
        {limit ? <line x1="0" x2="100" y1={40 - (limit / max) * 40} y2={40 - (limit / max) * 40} className="limit-line" vectorEffect="non-scaling-stroke" /> : null}
      </svg>
      <div className="small muted chart-caption">{pick !== null ? `${labels[pick]}: ${fmt(values[pick] ?? 0)}` : `${labels[0] ?? ''} … ${labels.at(-1) ?? ''}`}</div>
    </div>
  );
}

/** Горизонтальная полоска из частей; часть — класс штриховки. */
export function Stacked({ parts, total }: { parts: { key: string; value: number; title: string }[]; total?: number }) {
  const t = total ?? parts.reduce((a, p) => a + p.value, 0);
  if (!t) return <div className="stacked empty" />;
  return (
    <div className="stacked" role="img" aria-label={parts.map((p) => p.title).join(', ')}>
      {parts.filter((p) => p.value > 0).map((p) => (
        <span key={p.key} className={`seg seg-${p.key}`} style={{ width: `${(p.value / t) * 100}%` }} title={p.title} />
      ))}
    </div>
  );
}

/** Полоска «потрачено / лимит»; сверх лимита — штриховка. */
export function Meter({ value, max, label }: { value: number; max: number | null; label: string }) {
  const pct = max ? Math.min(100, (value / max) * 100) : 0;
  return (
    <div className={`meter ${max && value > max ? 'over' : ''}`} role="meter" aria-valuenow={value} aria-valuemax={max ?? undefined} aria-label={label}>
      <span style={{ width: `${max ? pct : 0}%` }} />
    </div>
  );
}

function Legend({ items }: { items: [string, string][] }) {
  return (
    <div className="row small muted legend">
      {items.map(([k, t]) => (
        <span key={k} className="row">
          <span className={`swatch seg-${k}`} /> {t}
        </span>
      ))}
    </div>
  );
}

// ---------------- экран ----------------

function useClosed(): [Set<string>, (s: string) => void] {
  const [closed, setClosed] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem('activity.closed') ?? '[]') as string[]);
    } catch {
      return new Set();
    }
  });
  const toggle = (s: string) =>
    setClosed((c) => {
      const next = new Set(c);
      if (next.has(s)) next.delete(s);
      else next.add(s);
      try {
        localStorage.setItem('activity.closed', JSON.stringify([...next]));
      } catch {}
      return next;
    });
  return [closed, toggle];
}

function Group({ id, title, closed, toggle, extra, children }: { id: Section; title: string; closed: Set<string>; toggle: (s: string) => void; extra?: ReactNode; children: ReactNode }) {
  const open = !closed.has(id);
  return (
    <section className="group activity-group" id={`activity-${id}`}>
      <div className="row">
        <h2 className="group-head grow">
          <button className="link group-toggle" aria-expanded={open} onClick={() => toggle(id)}>
            {open ? '▾' : '▸'} {title}
          </button>
        </h2>
        {extra}
      </div>
      {open && children}
    </section>
  );
}

export function Activity({ section }: { section?: string | undefined }) {
  const [period, setPeriod] = useState<Period>(() => {
    try {
      return (localStorage.getItem('activity.period') as Period | null) ?? '7d';
    } catch {
      return '7d';
    }
  });
  const view = useApi<View>(`/activity?period=${period}`);
  const health = useApi<Health>('/activity/health');
  const { data: agents } = useApi<{ id: string; name: string }[]>('/agents');
  const [closed, toggle] = useClosed();
  useLive((d) => {
    if (d.type === 'activity.recomputed') view.reload();
    if (d.type === 'alert.opened' || d.type === 'alert.resolved') health.reload();
  });
  useEffect(() => {
    try {
      localStorage.setItem('activity.period', period);
    } catch {}
  }, [period]);
  useEffect(() => {
    if (section) document.getElementById(`activity-${section}`)?.scrollIntoView({ block: 'start' });
  }, [section, view.data !== null]);
  const name = (id: string) => (id === 'team' ? 'Team' : (agents?.find((a) => a.id === id)?.name ?? id));
  const v = view.data;
  const h = health.data;
  const issues = h?.alerts.filter((a) => a.status === 'open') ?? [];

  return (
    <section className="system activity">
      <header className="screen-head">
        <h1>Activity</h1>
        <div className="row small">
          {PERIODS.map((p) => (
            <button key={p} className={`chip ${period === p ? 'active' : ''}`} onClick={() => setPeriod(p)}>
              {p === 'today' ? 'Today' : p}
            </button>
          ))}
        </div>
        <div className="row small muted">
          <button className={`link status-line ${issues.length ? 'issues' : ''}`} onClick={() => document.getElementById('activity-alerts')?.scrollIntoView({ block: 'center' })}>
            {h ? (issues.length ? `${issues.length} issue${issues.length === 1 ? '' : 's'}` : 'All good') : '…'}
          </button>
          <span className="grow">{v?.computedAt ? `counted ${ago(v.computedAt)}` : ''}</span>
          <Export period={period} />
        </div>
      </header>
      {view.error && <p className="error">{view.error}</p>}
      {v?.backfill && (
        <div className="card small">
          Counting history: {v.backfill.done} / {v.backfill.total} days
          <Meter value={v.backfill.done} max={v.backfill.total || 1} label="Backfill progress" />
        </div>
      )}
      {v && !v.computedAt && !v.backfill && <p className="muted small">No data yet — the first nightly run is at 00:20. Today is counted live.</p>}

      <Group id="health" title="Health" closed={closed} toggle={toggle}>
        {h ? <HealthSection h={h} reload={health.reload} /> : <p className="muted small">Loading…</p>}
      </Group>
      {v && (
        <>
          <Group id="team" title="Team" closed={closed} toggle={toggle}>
            <TeamSection v={v} name={name} period={period} />
          </Group>
          <Group id="stalled" title="Why it stalled" closed={closed} toggle={toggle}>
            <StalledSection name={name} />
          </Group>
          <Group id="engines" title="Engines & limits" closed={closed} toggle={toggle}>
            <EnginesSection v={v} />
          </Group>
          <Group id="tasks" title="Tasks & me" closed={closed} toggle={toggle}>
            <TasksSection v={v} />
          </Group>
          <Group id="money" title="Money (Acc)" closed={closed} toggle={toggle}>
            <MoneySection v={v} />
          </Group>
          <Group id="browser" title="Robot browser" closed={closed} toggle={toggle}>
            <BrowserSection v={v} h={h} />
          </Group>
          <Group id="pushes" title="Pushes" closed={closed} toggle={toggle}>
            <PushesSection v={v} />
          </Group>
        </>
      )}
    </section>
  );
}

function Export({ period }: { period: Period }) {
  const [money, setMoney] = useState(false);
  const [section, setSection] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const go = async () => {
    const q = new URLSearchParams({ period, ...(section && { section }), ...(money && { money: '1' }) });
    const r = await fetch(`/api/activity/export.csv?${q}`, { headers: { authorization: `Bearer ${getToken() ?? ''}` } });
    if (!r.ok) return setErr(`Export failed (${r.status})`);
    const url = URL.createObjectURL(await r.blob());
    Object.assign(document.createElement('a'), { href: url, download: `kityz-activity-${period}${section ? `-${section}` : ''}.csv` }).click();
    URL.revokeObjectURL(url);
  };
  return (
    <span className="row small">
      <select value={section} onChange={(e) => setSection(e.target.value)} aria-label="Section to export">
        <option value="">All sections</option>
        {['team', 'tasks', 'engines', 'money', 'browser', 'pushes'].map((s) => (
          <option key={s}>{s}</option>
        ))}
      </select>
      <label className="row">
        <input type="checkbox" checked={money} onChange={(e) => setMoney(e.target.checked)} /> include money
      </label>
      <button className="small secondary" onClick={() => void go()}>
        Export CSV
      </button>
      {err && <span className="error">{err}</span>}
    </span>
  );
}

// ---------------- Health ----------------

const SAMPLE_KEYS: Record<string, { label: string; unit: string }> = {
  diskFreePct: { label: 'Disk free', unit: '%' },
  cpuTemp: { label: 'CPU temperature', unit: '°C' },
  memUsedPct: { label: 'RAM used', unit: '%' },
  batWear: { label: 'Battery wear', unit: '%' },
  batTemp: { label: 'Battery temperature', unit: '°C' },
  dbMb: { label: 'Database', unit: 'MB' },
};

function HealthSection({ h, reload }: { h: Health; reload: () => void }) {
  const [chart, setChart] = useState<string | null>(null);
  const s = h.health;
  const fresh = s && h.healthAgeMin !== null && h.healthAgeMin <= 15;
  const spark = (k: string) => h.samples.map((x) => x.values[k]).filter((x): x is number => typeof x === 'number');
  const disk = s?.disks.length ? s.disks.reduce((a, b) => (b.free / b.total < a.free / a.total ? b : a)) : null;
  const units = s?.units.filter((u) => u.installed) ?? [];
  const bat = s?.battery;
  const machinesOn = h.machines.filter((m) => m.online).length;
  const tile = (key: string | null, title: string, value: ReactNode, sub: ReactNode, sparkKey?: string) => (
    <button className={`card tile ${chart === key && key ? 'active' : ''}`} onClick={() => key && setChart(chart === key ? null : key)} disabled={!key}>
      <span className="small muted">{title}</span>
      <strong>{value}</strong>
      <span className="small muted">{sub}</span>
      {sparkKey && <Spark values={spark(sparkKey)} label={`${title}, 7 days`} />}
    </button>
  );
  return (
    <>
      {!h.server && <p className="muted small">Server health (disk, backups, battery, services) is collected on the Linux server; here — runners and alerts only.</p>}
      {h.server && !s && <p className="small">The health collector is not installed yet: run <code>sudo bash /srv/kityz/scripts/deploy/server-setup.sh</code> on the server.</p>}
      {h.server && s && !fresh && <p className="small error">health.json is {Math.round(h.healthAgeMin ?? 0)} min old — the collector is not running.</p>}
      <div className="tiles">
        {h.server && tile('diskFreePct', 'Disk', disk ? `${((disk.free / disk.total) * 100).toFixed(0)} % free` : '—', disk ? `${bytes(disk.free)} of ${bytes(disk.total)}` : 'no data', 'diskFreePct')}
        {h.server && tile(null, 'Backup', ago(h.backup?.latestAt), h.backup?.latestAt ? `${bytes(h.backup.latestBytes)} · same disk only` : 'no backups yet')}
        {tile(null, 'Runners', `${machinesOn}/${h.machines.length} online`, h.machines.filter((m) => !m.online).map((m) => `${m.name} seen ${ago(m.lastSeenAt)}`).join(', ') || 'all online')}
        {h.server && tile(null, 'Services', units.length ? `${units.filter((u) => u.active === 'active').length}/${units.length} active` : '—', units.filter((u) => u.active !== 'active').map((u) => u.name).join(', ') || (units.length ? 'all running' : 'no data'))}
        {h.server && bat && tile('batWear', 'Battery', `${n(bat.capacity)} %${bat.wearPct !== null ? `, wear ${n(bat.wearPct)} %` : ''}`, [bat.tempC !== null && `${bat.tempC} °C`, bat.cycles !== null && `${bat.cycles} cycles`, bat.acOnline ? 'on AC' : bat.acOnline === false ? 'on battery' : null, bat.chargeLimit ? `limit ${bat.chargeLimit} %` : null].filter(Boolean).join(' · '), 'batWear')}
        {h.server && s && tile(null, 'Updates', s.updates?.security ? `${s.updates.security} security` : 'up to date', s.updates?.rebootRequired ? `reboot required since ${ago(s.updates.rebootSince)}` : 'no reboot needed')}
      </div>
      {h.server && s && (
        <p className="small muted">
          {[
            s.system.cpuTempC !== null && `CPU ${s.system.cpuTempC} °C`,
            s.system.memTotal && s.system.memAvailable !== null && `RAM ${Math.round((1 - s.system.memAvailable / s.system.memTotal) * 100)} % used`,
            s.system.load?.[0] !== null && s.system.load?.[0] !== undefined && `load ${s.system.load.map((x) => x ?? '—').join(' / ')}`,
            s.tailscale && `tailscale ${s.tailscale.online ? 'online' : 'offline'}${s.tailscale.serve === false ? ', serve off' : ''}`,
            s.ntp?.synced === false ? 'clock NOT synced' : s.ntp?.synced ? 'clock synced' : null,
            s.smart?.length ? `SMART ${s.smart.every((d) => d.passed !== false) ? 'passed' : 'FAILED'}` : 'SMART: no data',
            h.db && `DB ${bytes(h.db.bytes)} + WAL ${bytes(h.db.walBytes)}`,
            `health ${Math.round(h.healthAgeMin ?? 0)} min old`,
          ]
            .filter(Boolean)
            .join(' · ')}
        </p>
      )}
      {bat && (
        <div className="small muted">
          Swelling can’t be detected by software — look at the laptop once a month.{' '}
          {h.batteryTodo === null && (
            <span className="row">
              Add a monthly reminder?
              <button className="small" onClick={() => void api('/activity/battery-todo', { method: 'POST', body: { add: true } }).then(reload)}>
                Add
              </button>
              <button className="small secondary" onClick={() => void api('/activity/battery-todo', { method: 'POST', body: { add: false } }).then(reload)}>
                No thanks
              </button>
            </span>
          )}
        </div>
      )}
      {chart && <SampleChart k={chart} />}
      <div id="activity-alerts" className="alerts">
        {h.alerts.map((a) => (
          <AlertCard key={a.id} a={a} onDone={reload} />
        ))}
        {!h.alerts.length && <p className="small muted">No open alerts.</p>}
        {h.history.length > 0 && (
          <details className="small">
            <summary>Resolved recently</summary>
            <ul className="list">
              {h.history.map((a) => (
                <li key={a.id} className="muted">
                  {a.text} · {ago(a.openedAt)} → resolved {ago(a.resolvedAt)}
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </>
  );
}

function SampleChart({ k }: { k: string }) {
  const [days, setDays] = useState(14);
  const { data } = useApi<{ at: string; values: Record<string, number> }[]>(`/activity/samples?days=${days}`);
  const pts = (data ?? []).filter((x) => typeof x.values[k] === 'number');
  const meta = SAMPLE_KEYS[k] ?? { label: k, unit: '' };
  // ≤ 200 столбиков: средние по равным кускам
  const step = Math.max(1, Math.ceil(pts.length / 200));
  const vals: number[] = [];
  const labels: string[] = [];
  for (let i = 0; i < pts.length; i += step) {
    const part = pts.slice(i, i + step);
    vals.push(part.reduce((a, p) => a + p.values[k]!, 0) / part.length);
    labels.push(new Date(part[0]!.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }));
  }
  return (
    <div className="card">
      <div className="row small">
        <strong className="grow">{meta.label}</strong>
        {[14, 180].map((d) => (
          <button key={d} className={`chip ${days === d ? 'active' : ''}`} onClick={() => setDays(d)}>
            {d} days
          </button>
        ))}
      </div>
      {vals.length ? <Bars values={vals} labels={labels} fmt={(x) => `${x.toFixed(1)} ${meta.unit}`} label={`${meta.label}, ${days} days`} /> : <p className="small muted">No samples yet.</p>}
    </div>
  );
}

function AlertCard({ a, onDone }: { a: Alert; onDone: () => void }) {
  const snooze = (days: 1 | 7) => void api(`/alerts/${a.id}/snooze`, { method: 'POST', body: { days } }).then(onDone, onDone);
  return (
    <div className={`card alert-card sev-${a.severity} ${a.status}`}>
      <div className="row small">
        <strong className="sev">{a.severity === 'urgent' ? 'URGENT' : a.severity}</strong>
        <span className="muted grow">
          {ago(a.openedAt)}
          {a.status === 'snoozed' && a.snoozedUntil ? ` · snoozed until ${new Date(a.snoozedUntil).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' })}` : ''}
        </span>
      </div>
      <div>{a.text}</div>
      {a.status === 'open' && (
        <div className="row">
          <button className="small secondary" onClick={() => snooze(1)}>
            Snooze 1 day
          </button>
          <button className="small secondary" onClick={() => snooze(7)}>
            Snooze 7 days
          </button>
        </div>
      )}
    </div>
  );
}

// ---------------- Team ----------------

function TeamSection({ v, name, period }: { v: View; name: (id: string) => string; period: Period }) {
  const [open, setOpen] = useState<string | null>(null);
  const rows: Record<string, Record<string, number> & { total: number }> = {};
  for (const [k, x] of Object.entries(v.totals.jobs ?? {})) {
    const p = parseDim(k);
    const r = (rows[p.agent ?? '?'] ??= { total: 0 });
    r.total += x;
    r[p.status ?? '?'] = (r[p.status ?? '?'] ?? 0) + x;
  }
  const work = Object.fromEntries(by(v.totals.work_min, 'agent'));
  const memNew = Object.fromEntries(by(v.totals.memory_new, 'agent'));
  const memUsed = Object.fromEntries(by(v.totals.memory_used, 'agent'));
  const writes = Object.fromEntries(by(v.totals.vault_writes, 'agent'));
  const denied = Object.fromEntries(by(v.totals.tool_denied, 'agent'));
  const agentsAll = [...new Set([...Object.keys(rows), ...Object.keys(work), ...Object.keys(memNew), ...Object.keys(denied)])].filter((a) => a !== 'team');
  const reasons = new Map<string, { count: number; agents: Set<string> }>();
  for (const [k, x] of Object.entries(v.totals.failed_reasons ?? {})) {
    const p = parseDim(k);
    const r = reasons.get(p.error ?? '?') ?? { count: 0, agents: new Set() };
    r.count += x;
    r.agents.add(p.agent ?? '?');
    reasons.set(p.error ?? '?', r);
  }
  if (!agentsAll.length) return <p className="muted small">No agent runs in this period.</p>;
  return (
    <>
      <Legend items={[['done', 'done'], ['failed', 'failed'], ['limit', 'limit'], ['cancelled', 'cancelled']]} />
      <ul className="list">
        {agentsAll
          .sort((a, b) => (rows[b]?.total ?? 0) - (rows[a]?.total ?? 0))
          .map((a) => {
            const r: Record<string, number> = rows[a] ?? { total: 0 };
            return (
              <li key={a} className="card agent-row">
                <button className="link row nowrap agent-row-head" onClick={() => setOpen(open === a ? null : a)} aria-expanded={open === a}>
                  <span className="activity-avatar" aria-hidden="true">
                    <Entity agent={a} size={36} />
                  </span>
                  <strong className="grow">{name(a)}</strong>
                  <span className="small muted">{r.total} runs</span>
                </button>
                <Stacked parts={STATUSES.map((s) => ({ key: s, value: r[s] ?? 0, title: `${r[s] ?? 0} ${s}` }))} />
                <div className="small muted">
                  {STATUSES.filter((s) => r[s]).map((s) => `${r[s]} ${s}`).join(' · ') || 'no runs'} · {mins(work[a])} of work
                  {denied[a] ? ` · ${denied[a]} tool refusals` : ''}
                  {writes[a] ? ` · ${writes[a]} vault writes` : ''}
                  {memNew[a] || memUsed[a] ? ` · memory +${memNew[a] ?? 0} / used ${memUsed[a] ?? 0}` : ''}
                </div>
                {open === a && <AgentJobs agent={a} period={period} />}
              </li>
            );
          })}
      </ul>
      {reasons.size > 0 && (
        <div className="small">
          <strong>Why runs failed</strong>
          <ul className="list">
            {[...reasons]
              .sort((a, b) => b[1].count - a[1].count)
              .slice(0, 6)
              .map(([e, r]) => (
                <li key={e}>
                  {r.count}× {e} <span className="muted">({[...r.agents].map(name).join(', ')})</span>
                </li>
              ))}
          </ul>
        </div>
      )}
    </>
  );
}

function AgentJobs({ agent, period }: { agent: string; period: Period }) {
  const [status, setStatus] = useState('');
  const { data } = useApi<{ id: string; title: string; status: string; finishedAt: string; error: string }[]>(`/activity/jobs?agent=${agent}&period=${period}${status ? `&status=${status}` : ''}`);
  return (
    <div className="agent-jobs">
      <div className="row small">
        {['', ...STATUSES].map((s) => (
          <button key={s} className={`chip ${status === s ? 'active' : ''}`} onClick={() => setStatus(s)}>
            {s || 'all'}
          </button>
        ))}
      </div>
      <ul className="list small">
        {data?.map((j) => (
          <li key={j.id}>
            <a href={`#/jobs/${j.id}`} className="link">
              {j.title}
            </a>{' '}
            <span className="muted">
              · {j.status} · {ago(j.finishedAt)}
              {j.error ? ` · ${j.error}` : ''}
            </span>
          </li>
        ))}
        {data?.length === 0 && <li className="muted">Nothing.</li>}
      </ul>
    </div>
  );
}

// ---------------- Why it stalled ----------------

const WAIT_KEYS = ['machine_offline', 'engine_exhausted', 'engine_busy', 'paused', 'daily_cap'] as const;

function StalledSection({ name }: { name: (id: string) => string }) {
  const [day, setDay] = useState(yesterday);
  const { data } = useApi<Stalled>(`/activity/stalled?day=${day}`);
  const max = Math.max(1, ...(data?.hours.map((h) => Object.values(h.byCode).reduce((a, b) => a + b, 0)) ?? []));
  const top = Object.entries(data?.totals ?? {}).sort((a, b) => b[1] - a[1]);
  return (
    <>
      <div className="row small">
        <label className="row">
          Day <input type="date" value={day} max={new Date().toLocaleDateString('en-CA')} onChange={(e) => e.target.value && setDay(e.target.value)} />
        </label>
        <span className="muted grow">{top.length ? `Mostly waited: ${top.map(([c, m]) => `${WAIT_TEXT[c] ?? c} ${mins(m)}`).join(', ')}` : 'Nothing waited this day.'}</span>
      </div>
      {data && top.length > 0 && (
        <>
          <div className="timeline" role="img" aria-label={`Waiting by hour on ${day}`}>
            {data.hours.map((h, i) => {
              const total = Object.values(h.byCode).reduce((a, b) => a + b, 0);
              return (
                <div key={i} className="tl-col" title={`${h.hour}:00 — ${h.jobs} waiting${total ? `: ${Object.entries(h.byCode).map(([c, m]) => `${WAIT_TEXT[c] ?? c} ${mins(m)}`).join(', ')}` : ''}`}>
                  <div className="tl-stack" style={{ height: `${(total / max) * 100}%` }}>
                    {WAIT_KEYS.filter((c) => h.byCode[c]).map((c) => (
                      <span key={c} className={`seg seg-${c}`} style={{ flexGrow: h.byCode[c] }} />
                    ))}
                  </div>
                  <span className="tl-hour">{i % 3 === 0 ? h.hour : ''}</span>
                </div>
              );
            })}
          </div>
          <Legend items={WAIT_KEYS.filter((c) => data.totals[c]).map((c) => [c, WAIT_TEXT[c]!])} />
        </>
      )}
      {data && data.events.length > 0 && (
        <ul className="list small">
          {data.events.map((e, i) => (
            <li key={i}>
              <span className="muted">{hhmm(e.at)}</span> {e.text}
            </li>
          ))}
        </ul>
      )}
      {data && data.jobs.length > 0 && (
        <details className="small">
          <summary>{data.jobs.length} runs waited</summary>
          <ul className="list">
            {data.jobs.map((j) => (
              <li key={j.id}>
                <a className="link" href={`#/jobs/${j.id}`}>
                  {j.title}
                </a>{' '}
                <span className="muted">
                  · {name(j.agent)} · {WAIT_TEXT[j.code] ?? j.code}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

// ---------------- Engines & limits ----------------

function useNow(ms = 1_000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}
function countdown(to: string, now: number): string {
  const s = Math.max(0, Math.round((Date.parse(to) - now) / 1_000));
  const h = Math.floor(s / 3_600);
  const m = Math.floor((s % 3_600) / 60);
  return h ? `${h} h ${m} min` : m ? `${m} min ${s % 60} s` : `${s} s`;
}

function forecastText(f: Engines['engines'][number]['forecast'], engine: string): string {
  if ('asleepUntil' in f && f.asleepUntil) return `asleep until ${hhmm(f.asleepUntil)}`;
  switch (f.kind) {
    case 'not_enough_history':
      return `forecast: not enough history (${f.windows} of 3 limit windows)`;
    case 'idle':
      return `estimate: no turns in the last 2 h · usually ~${f.typical} turns per window, ${f.used} used`;
    case 'past':
      return `estimate: past the usual ${f.typical} turns per window (${f.used} used)`;
    case 'eta':
      return `estimate: at this pace ${ENGINE[engine] ?? engine} hits the limit ≈ ${hhmm(new Date(f.at).toISOString())} · ${f.used}/${f.typical} turns`;
  }
}

function EnginesSection({ v }: { v: View }) {
  const now = useNow();
  const engines = useApi<EngineView[]>('/engines');
  useLive((d) => d.type === 'engine.updated' && engines.setData(d.data));
  const labels = v.days.map(dayLabel);
  const tokens = Object.fromEntries(by(v.totals.tokens, 'kind'));
  return (
    <>
      <div className="cards two">
        {engines.data?.map((e) => {
          const extra = v.engines.engines.find((x) => x.engine === e.engine);
          const runs = v.series.engine_jobs?.[`engine=${e.engine}`] ?? [];
          const turns = v.series.engine_turns?.[`engine=${e.engine}`] ?? [];
          const tk = by(v.totals.tokens, 'engine').find(([x]) => x === e.engine)?.[1] ?? 0;
          const cost = sumOf(v.totals.cost_usd, (d) => d.engine === e.engine);
          return (
            <div key={e.engine} className={`card engine engine-${e.engine}`}>
              <div className="row">
                <strong>{ENGINE[e.engine]}</strong>
                <span className={`state tone-${STATE_TONE[e.state]}`}>
                  <span className="dot" /> {STATE_TEXT[e.state]}
                  {e.source === 'manual' && <span className="muted"> (manual)</span>}
                </span>
              </div>
              {e.state !== 'ok' && e.resetAt && (
                <div className="small">
                  resets at {hhmm(e.resetAt)} · in <strong>{countdown(e.resetAt, now)}</strong>
                </div>
              )}
              {extra && <div className="small">{forecastText(extra.forecast, e.engine)}</div>}
              <div className="small muted">
                tasks {e.slots.main.used}/{e.slots.main.total} · chat {e.slots.fast.used}/{e.slots.fast.total}
                {e.slots.session && ` · sessions ${e.slots.session.used}/${e.slots.session.total}`}
                {tk ? ` · ${n(tk)} tokens` : ''}
                {cost ? ` · ≈ $${cost.toFixed(2)} API equivalent (not a charge)` : ''}
              </div>
              {runs.some(Boolean) && (
                <>
                  <div className="small muted">runs per day</div>
                  <Bars values={runs} labels={labels} label={`${ENGINE[e.engine]} runs per day`} />
                </>
              )}
              {turns.some(Boolean) && (
                <>
                  <div className="small muted">turns per day</div>
                  <Bars values={turns} labels={labels} label={`${ENGINE[e.engine]} turns per day`} />
                </>
              )}
              <div className="row small">
                {e.state === 'ok' ? (
                  <button className="link" onClick={() => void api(`/engines/${e.engine}`, { method: 'PATCH', body: { state: 'exhausted', resetAt: new Date(Date.now() + 3_600_000).toISOString() } })}>
                    Mark exhausted for an hour
                  </button>
                ) : (
                  <button className="link" onClick={() => void api(`/engines/${e.engine}`, { method: 'PATCH', body: { state: 'ok' } })}>
                    Back to ok
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {(tokens.input || tokens.output) && (
        <p className="small muted">
          Tokens: {n(tokens.input)} in · {n(tokens.output)} out{tokens.cache_read ? ` · ${n(tokens.cache_read)} from cache` : ''}. The “API equivalent” is what the same tokens would cost on the API — on a subscription it is not a charge.
        </p>
      )}
      {v.engines.events.length > 0 && (
        <ul className="list small">
          {v.engines.events.slice(0, 12).map((e, i) => (
            <li key={i}>
              <span className="muted">{new Date(e.at).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span> {ENGINE[e.engine] ?? e.engine}:{' '}
              {e.type === 'limit_reached' ? `limit reached${e.resetAt ? `, reset ${hhmm(e.resetAt)}` : ''}` : e.type === 'limit_warning' ? 'limit is close' : 'switched engine'}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

// ---------------- Tasks & me ----------------

function TasksSection({ v }: { v: View }) {
  const t = v.totals;
  const created = Object.fromEntries(by(t.tasks_created, 'for'));
  const closed = Object.fromEntries(by(t.tasks_closed, 'for'));
  const waits = by(t.queue_wait_min, 'code');
  const stat = (title: string, value: ReactNode, sub?: ReactNode) => (
    <div className="card tile">
      <span className="small muted">{title}</span>
      <strong>{value}</strong>
      {sub && <span className="small muted">{sub}</span>}
    </div>
  );
  return (
    <>
      <div className="tiles">
        {stat('Created', n(sumOf(t.tasks_created)), `me ${n(created.me)} · agents ${n(created.agents)}`)}
        {stat('Closed', n(sumOf(t.tasks_closed)), `me ${n(closed.me)} · agents ${n(closed.agents)}`)}
        {stat('My todos overdue', n(sumOf(t.todos_overdue)), `at end of day (avg) · moved later ${n(sumOf(t.todos_moved))}`)}
        {stat('Agent task time', mins(sumOf(t.agent_task_median_min)), `median · p90 ${mins(sumOf(t.agent_task_p90_min))}`)}
        {stat('My answers to approvals', mins(sumOf(t.approval_answer_median_min)), `median · ${n(sumOf(t.approvals_expired))} expired unanswered`)}
      </div>
      {waits.length > 0 && <p className="small muted">Waiting in the queue: {waits.map(([c, m]) => `${WAIT_TEXT[c] ?? c} ${mins(m)}`).join(' · ')}</p>}
    </>
  );
}

// ---------------- Money ----------------

function MoneySection({ v }: { v: View }) {
  const [shown, setShown] = useState(false);
  const m = v.money;
  if (!m) return <p className="muted small">Acc is not on the team.</p>;
  const elapsed = Math.max(1, 7 - m.week.daysLeft);
  const merchants = by(v.totals.money_merchant, 'merchant').slice(0, 10);
  const amt = (c: number | null | undefined) => <span className="amount">{eur(c)}</span>;
  return (
    <div className={`money-dash ${shown ? '' : 'blurred'}`} onClick={() => setShown(true)}>
      {!shown && <p className="small muted">Amounts are hidden — tap to show.</p>}
      <div className="small muted">
        Week {m.week.from} … {m.week.to}: {amt(m.week.spent)}
        {m.week.limit ? <> / {amt(m.week.limit)}</> : null} · {m.week.daysLeft} days left
      </div>
      <ul className="list">
        {m.week.categories
          .filter((c) => c.limit || c.spent)
          .map((c) => {
            const pace = Math.round((c.spent / elapsed) * 7);
            const over = c.limit ? pace - c.limit : 0;
            return (
              <li key={c.id} className="money-cat">
                <div className="row small">
                  <span className="grow">{c.label}</span>
                  {amt(c.spent)}
                  {c.limit ? <span className="muted">/ {amt(c.limit)}</span> : null}
                </div>
                {c.limit ? <Meter value={c.spent} max={c.limit} label={`${c.label}: spent of limit`} /> : null}
                {c.limit ? (
                  <div className="small muted">
                    {c.spent <= c.limit ? <>left {amt(c.limit - c.spent)}</> : <>over by {amt(c.spent - c.limit)}</>}
                    {m.week.daysLeft > 0 && over > 0 ? <> · at this pace by Sunday: +{amt(over)} over</> : null}
                  </div>
                ) : null}
              </li>
            );
          })}
      </ul>
      <div className="small">
        <strong>Month {m.month.ym}</strong> · spent {amt(m.month.spent)}
        <ul className="list">
          {Object.entries(m.month.bySpace)
            .filter(([, s]) => s.spent || s.cap)
            .map(([space, s]) => (
              <li key={space} className="row">
                <span className="grow">{space}</span> {amt(s.spent)}
                {s.cap ? <span className="muted">/ {amt(s.cap)}</span> : null}
              </li>
            ))}
        </ul>
      </div>
      <div className="small muted">Last 8 weeks</div>
      <div className="amount-chart">
        <Bars values={m.weeks.map((w) => w.spent)} labels={m.weeks.map((w) => `week of ${w.from}`)} fmt={(c) => eur(c)} limit={m.week.limit} label="Spending per week, 8 weeks" />
      </div>
      {merchants.length > 0 && (
        <div className="small">
          <strong>Top merchants</strong> ({v.from} … {v.to})
          <ol className="list">
            {merchants.map(([k, c]) => (
              <li key={k} className="row">
                <span className="grow">{k}</span> {amt(c)}
              </li>
            ))}
          </ol>
        </div>
      )}
      {(m.drafts > 0 || m.uncategorized > 0) && (
        <a className="link small" href="#/money" onClick={(e) => e.stopPropagation()}>
          {m.drafts} waiting for Acc{m.uncategorized ? ` · ${m.uncategorized} without a category` : ''} → Money
        </a>
      )}
    </div>
  );
}

// ---------------- Robot browser ----------------

function BrowserSection({ v, h }: { v: View; h: Health | null }) {
  const t = v.totals;
  const steps = by(t.browser_steps, 'site');
  const errors = Object.fromEntries(by(t.browser_errors, 'site'));
  const denied = Object.fromEntries(by(t.browser_denied, 'site'));
  const commits = Object.fromEntries(by(t.browser_commit, 'outcome'));
  const sites = h?.sites.filter((s) => s.status !== 'connected') ?? [];
  return (
    <>
      {!steps.length && <p className="muted small">The robot browser was not used in this period.</p>}
      {steps.length > 0 && (
        <>
          <p className="small muted">
            {n(sumOf(t.browser_tasks))} runs · {mins(sumOf(t.browser_session_min))} in the browser · Take control {n(sumOf(t.take_control))}×
          </p>
          <ul className="list small">
            {steps.map(([site, x]) => (
              <li key={site} className="row">
                <span className="grow">{site}</span> {x} steps{errors[site] ? ` · ${errors[site]} errors` : ''}
                {denied[site] ? ` · ${denied[site]} refused` : ''}
              </li>
            ))}
          </ul>
          <p className="small">
            Final actions: asked {n(commits.asked)} · approved {n(commits.approved)} · denied by me {n(commits.denied_by_me)} · expired {n(commits.expired)} · forbidden {n(commits.forbidden)}
          </p>
        </>
      )}
      {sites.length > 0 && (
        <ul className="list small">
          {sites.map((s) => (
            <li key={s.site}>
              {s.site}: {s.status.replace('_', ' ')} since {ago(s.since)}
            </li>
          ))}
        </ul>
      )}
      <p className="small muted">
        Replay screenshots: {bytes(h?.replayBytes ?? 0)} ·{' '}
        <a className="link" href="#/system/robot">
          Robot browser and Replay →
        </a>
      </p>
    </>
  );
}

// ---------------- Pushes ----------------

function PushesSection({ v }: { v: View }) {
  const res = Object.fromEntries(by(v.totals.pushes, 'result'));
  const kinds = by(v.totals.pushes, 'kind').filter(([k]) => k !== 'digest');
  const daily = v.daily.pushes ?? [];
  if (!sumOf(v.totals.pushes)) return <p className="muted small">No pushes in this period.</p>;
  return (
    <>
      {v.days.length > 1 && <Bars values={daily} labels={v.days.map(dayLabel)} label="Push events per day" />}
      <p className="small">
        Sent {n((res.sent ?? 0) + (res.urgent ?? 0))} ({n(res.urgent)} urgent) · held for quiet hours / rate limit {n(res.deferred)} · went out in a digest {n(res.digest)} · dropped {n(res.dropped)}
      </p>
      <p className="small muted">
        By kind: {kinds.map(([k, x]) => `${k} ${x}`).join(' · ')}
        {res.failed || res.gone ? ` · delivery errors ${n(res.failed)} · expired subscriptions removed ${n(res.gone)}` : ''}
      </p>
    </>
  );
}
