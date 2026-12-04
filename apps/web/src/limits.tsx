// Экран System: очередь запусков, пауза и «стоп всем» (раздел 9), vault, это устройство, уборка.
// Движки и лимиты (3.1) переехали в Activity (6.5): #/limits ведёт туда.
import { useState, type ReactNode } from 'react';
import { VaultCard } from './vaultstatus.tsx';
import { api, setToken, useApi, useLive, type QueueItem } from './api.ts';
import { stopAll, usePaused } from './control.ts';
import { APP_COMMIT, APP_VERSION } from './version.ts';
import { SoundCard } from './cats/sound.tsx';
import { setTheme, useTheme, type Theme } from './theme.ts';
import { PushCard } from './reminders.tsx';

const WAIT_RU: Record<string, string> = {
  machine_offline: 'machine offline',
  engine_busy: 'slot busy',
  engine_exhausted: 'engine at limit',
  paused: 'paused',
  daily_cap: 'daily cap',
  folder_busy: 'folder busy',
};

/** Разделы System со своими экранами: плитка — название и одна строка, о чём он. */
const AREAS: [href: string, title: string, desc: string][] = [
  ['#/system/activity', 'Activity', 'Engines, limits, server health and the week in numbers'],
  ['#/system/memory', 'Memory', 'What the crew remembers about you and your projects'],
  ['#/system/robot', 'Robot browser', 'The isolated browser agents use: live view and screenshots'],
  ['#/system/skills', 'Skills', 'Skills and plugins each agent can use'],
  ['#/system/integrations', 'Integrations', 'Weather and other services that add widgets to Home'],
];

/** Строка настроек: слева название и что она меняет, справа сама настройка. */
function Setting({ title, desc, children }: { title: string; desc: string; children: ReactNode }) {
  return (
    <section className="setting">
      <div className="setting-label">
        <h2>{title}</h2>
        <p className="muted small">{desc}</p>
      </div>
      <div className="setting-panel">{children}</div>
    </section>
  );
}

export function Limits() {
  const paused = usePaused();
  const queue = useApi<QueueItem[]>('/queue');
  const { data: agents } = useApi<{ id: string; name: string }[]>('/agents');
  useLive((d) => {
    if (d.type === 'queue.updated') queue.setData(d.data);
  });
  const name = (id: string) => agents?.find((a) => a.id === id)?.name ?? id;

  return (
    <section className="system">
      <header className="screen-head">
        <h1>System</h1>
        <div className="muted small">
          Astral v{APP_VERSION} · {APP_COMMIT}
        </div>
      </header>
      <nav className="system-areas" aria-label="System areas">
        {AREAS.map(([href, title, desc]) => (
          <a key={href} className="card area" href={href}>
            <strong>{title}</strong>
            <span className="muted small">{desc}</span>
          </a>
        ))}
      </nav>
      <Setting title="Queue" desc="Jobs waiting for a free engine slot. Pause stops new starts; running jobs finish.">
        <div className="card">
          <div className="row">
            {paused ? (
              <button className="primary" onClick={() => void api('/control/resume', { method: 'POST' })}>
                Resume queue
              </button>
            ) : (
              <button className="secondary" onClick={() => void api('/control/pause', { method: 'POST' })}>
                Pause queue
              </button>
            )}
            <button className="danger" onClick={() => void stopAll()}>
              Stop all
            </button>
            {paused && <span className="muted small">Paused: running jobs finish, nothing new starts.</span>}
          </div>
          {queue.data && !queue.data.length && <p className="muted small queue-empty">The queue is empty.</p>}
          {!!queue.data?.length && (
            <ul className="home-list queue">
              {queue.data.map((q) => (
                <li key={q.job.id} className="home-row">
                  <span className="pos">{q.position}</span>
                  <span className="home-text grow">
                    <span className="ellipsis">
                      {q.job.taskId.startsWith('chat-') && !q.job.taskId.startsWith('chat-s-') ? `Chat with ${name(q.agent)}` : q.task.title}
                      {q.task.priority !== 'normal' && <span className="muted small"> · {q.task.priority}</span>}
                    </span>
                    <span className="small wait-reason">
                      {q.job.taskId.startsWith('chat-s-') ? 'Session' : name(q.agent)} · {q.job.wait ? `${WAIT_RU[q.job.wait.code] ?? q.job.wait.code}: ${q.job.wait.text}` : 'starting…'}
                    </span>
                  </span>
                  <button className="small secondary" onClick={() => void api(`/jobs/${q.job.id}/cancel`, { method: 'POST' })}>
                    Cancel
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Setting>
      <Setting title="Vault" desc="Your Obsidian vault: the crew reads and files notes there.">
        <VaultCard />
      </Setting>
      <Setting title="Theme" desc="Light, dark or the same as the system. Saved in this browser.">
        <ThemeCard />
      </Setting>
      <Setting title="Sound" desc="Short sounds when an agent finishes, fails or needs you. Saved on this device.">
        <SoundCard />
      </Setting>
      <Setting title="Notifications" desc="Push to this device: reminders, and agents that need you.">
        <PushCard />
      </Setting>
      <Setting title="Cleanup" desc="Old workspaces, merged branches and raw run logs on the machines.">
        <div className="card">
          <Janitor />
        </div>
      </Setting>
      <Setting title="This browser" desc="Signing out removes the app token from this browser only.">
        <div className="card">
          <button className="danger" onClick={() => setToken(null)}>
            Sign out of this browser
          </button>
        </div>
      </Setting>
    </section>
  );
}

interface JanitorView {
  confirmed: boolean;
  lastRun: string | null;
  plan: { workspaces: { taskId: string; title: string; reason: string }[]; branches: { branch: string; title: string; reason: string }[]; logs: { jobs: number } };
  log: { at: string; kind: string; target: string; reason: string; bytes: number | null; ok: boolean; error: string | null }[];
}

/** Уборка: план, место, журнал и «Убрать сейчас». Первая уборка — только по кнопке. */
const THEMES: [Theme, string][] = [
  ['light', 'Light'],
  ['auto', 'Auto'],
  ['dark', 'Dark'],
];
function ThemeCard() {
  const theme = useTheme();
  return (
    <div className="card theme-card">
      <div className="segmented" role="group" aria-label="Theme">
        {THEMES.map(([t, label]) => (
          <button key={t} className={theme === t ? 'active' : ''} aria-pressed={theme === t} onClick={() => setTheme(t)}>
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}

function Janitor() {
  const { data, reload } = useApi<JanitorView>('/janitor');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  if (!data) return null;
  const go = (dryRun: boolean) => {
    setBusy(true);
    api<{ results: { bytes?: number; ok: boolean }[]; offline: string[]; purgedRows: number }>('/janitor/run', { method: 'POST', body: { dryRun } })
      .then((r) => {
        const mb = Math.round(r.results.reduce((a, x) => a + (x.bytes ?? 0), 0) / 1_048_576);
        setNote(`${dryRun ? 'Would free' : 'Freed'} ~${mb} MB${r.offline.length ? ` · offline: ${r.offline.join(', ')}` : ''}${r.purgedRows ? ` · log rows: ${r.purgedRows}` : ''}`);
        reload();
      }, (e: Error) => setNote(e.message))
      .finally(() => setBusy(false));
  };
  const p = data.plan;
  return (
    <>
      <p className="muted small">
        {data.confirmed ? `Daily after 04:00${data.lastRun ? ` · last ${new Date(data.lastRun).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' })}` : ''}` : 'Not run yet: the first cleanup is manual, then it runs daily.'}
      </p>
      <ul className="list small">
        {p.workspaces.map((w) => (
          <li key={w.taskId}>workspace · {w.title} · {w.reason}</li>
        ))}
        {p.branches.map((b) => (
          <li key={b.branch}>branch {b.branch} · {b.reason}</li>
        ))}
        {p.logs.jobs > 0 && <li>raw logs of {p.logs.jobs} old runs</li>}
        {!p.workspaces.length && !p.branches.length && !p.logs.jobs && <li className="muted">nothing to clean</li>}
      </ul>
      <div className="row">
        <button className="secondary" disabled={busy} onClick={() => go(true)}>
          Estimate space
        </button>
        <button disabled={busy} onClick={() => go(false)}>
          Clean up now
        </button>
      </div>
      {note && <p className="small">{note}</p>}
      {data.log.length > 0 && (
        <details className="small">
          <summary>Deletion log</summary>
          <ul className="list">
            {data.log.map((l, i) => (
              <li key={i} className={l.ok ? '' : 'error'}>
                {new Date(l.at).toLocaleDateString('en-GB')} · {l.kind} {l.target} · {l.reason}
                {l.bytes ? ` · ${Math.round(l.bytes / 1_048_576)} MB` : ''}
                {l.error && ` · ${l.error}`}
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}
