// System → Robot browser (6.2): подключение сайтов (мой логин через живой просмотр), живой просмотр вкладок агентов
// с Take control, Replay шагов задачи. Кадры и ввод — по WebSocket с билетом, только токен приложения.
import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type WheelEvent } from 'react';
import { api, useApi, useLive } from './api.ts';
import { Shot } from './approvals.tsx';

interface SiteView {
  id: string;
  name: string;
  domains: string[];
  configured: boolean;
  status: 'connected' | 'logged_out' | 'disconnected';
  checkedAt: string | null;
  busy: string | null;
}
interface TabView {
  id: string;
  site: string;
  jobId: string | null;
  agent: string | null;
  agentName: string | null;
  taskId: string | null;
  taskTitle: string | null;
  controlled: boolean;
}
export interface BrowserView {
  enabled: boolean;
  sites: SiteView[];
  tabs: TabView[];
}
interface Step {
  id: string;
  taskId: string | null;
  jobId: string;
  agent: string;
  at: string;
  tool: string;
  site: string | null;
  target: string | null;
  result: string;
  shot: string | null;
}

const STATUS = { connected: 'Connected', logged_out: 'Logged out', disconnected: 'Not connected' } as const;
const time = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const hms = (iso: string) => new Date(iso).toLocaleTimeString('en-GB');

export function Robot({ task }: { task?: string | undefined }) {
  const { data, setData, error } = useApi<BrowserView>('/browser');
  const [tab, setTab] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [sure, setSure] = useState<string | null>(null);
  useLive((d) => {
    if (d.type === 'browser.updated') setData(d.data as BrowserView);
  });
  const tabs = data?.tabs ?? [];
  useEffect(() => {
    if (tab && !tabs.some((t) => t.id === tab)) setTab(null);
    if (!tab && tabs.length === 1) setTab(tabs[0]!.id);
  }, [tabs, tab]);

  const act = (p: Promise<unknown>) => p.then(() => setErr(null), (e: Error) => setErr(e.message));
  const connect = (s: SiteView) => act(api<{ tab: string }>(`/browser/sites/${s.id}/connect`, { method: 'POST' }).then((r) => setTab(r.tab)));

  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted center">Loading…</p>;
  if (!data.enabled)
    return (
      <section className="system">
        <header className="screen-head">
          <h1>Robot browser</h1>
        </header>
        <div className="card">
          <p className="muted small">The robot browser runs only on the server. Set it up once with scripts/deploy/browser-setup.sh (see docs/qa/6.2-robot-browser.md).</p>
        </div>
      </section>
    );

  return (
    <section className="system robot">
      <header className="screen-head">
        <h1>Robot browser</h1>
        <div className="row muted small">
          <span>Life's own browser on the server. Final actions always wait for you.</span>
        </div>
      </header>
      {err && <p className="error">{err}</p>}

      <div className="group">
        <h2 className="group-head">Sites</h2>
        <div className="cards two">
          {data.sites.map((s) => {
            const own = tabs.find((t) => t.id === `owner:${s.id}`);
            return (
              <div key={s.id} className="card">
                <div className="row">
                  <strong className="grow">{s.name}</strong>
                  <span className={`badge ${s.status === 'connected' ? 'status-ok' : s.status === 'logged_out' ? 'status-wait' : ''}`}>{s.configured ? STATUS[s.status] : 'Not set up'}</span>
                </div>
                <div className="muted small">
                  {s.configured ? s.domains.join(', ') : `Add domains in config/browser-sites/${s.id}.yaml`}
                  {s.checkedAt && ` · checked ${time(s.checkedAt)}`}
                  {s.busy && s.busy !== 'owner' && ' · in use by a task'}
                </div>
                {s.configured && (
                  <div className="row">
                    {own ? (
                      <>
                        <button onClick={() => void act(api(`/browser/sites/${s.id}/check`, { method: 'POST' }))}>I'm logged in — check</button>
                        <button className="secondary" onClick={() => void act(api(`/browser/tabs/${own.id}/close`, { method: 'POST' }))}>
                          Close
                        </button>
                      </>
                    ) : (
                      <button onClick={() => void connect(s)}>{s.status === 'connected' ? 'Open' : 'Connect'}</button>
                    )}
                    {s.status !== 'disconnected' &&
                      (sure === s.id ? (
                        <button className="danger" onClick={() => (setSure(null), void act(api(`/browser/sites/${s.id}/disconnect`, { method: 'POST' })))}>
                          Log out and clear — sure?
                        </button>
                      ) : (
                        <button className="secondary" onClick={() => setSure(s.id)}>
                          Disconnect
                        </button>
                      ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      <div className="group">
        <h2 className="group-head">Live</h2>
        {tabs.length === 0 ? (
          <p className="muted small">No open tabs. Connect a site above, or wait for Life to use the browser.</p>
        ) : (
          <>
            <div className="row">
              {tabs.map((t) => (
                <button key={t.id} className={`chip ${t.id === tab ? 'active' : ''}`} onClick={() => setTab(t.id)}>
                  {t.agentName ? `${t.agentName}: ` : 'You: '}
                  {data.sites.find((s) => s.id === t.site)?.name ?? t.site}
                  {t.taskTitle ? ` — ${t.taskTitle}` : ''}
                </button>
              ))}
            </div>
            {tab && <Live key={tab} tab={tabs.find((t) => t.id === tab)!} />}
          </>
        )}
      </div>

      <Replay task={task} />
    </section>
  );
}

/** Кадры вкладки; мои клики, ввод и прокрутка — только пока у меня управление (своя вкладка — всегда). */
function Live({ tab }: { tab: TabView }) {
  const [frame, setFrame] = useState<{ src: string; w: number; h: number } | null>(null);
  const [text, setText] = useState('');
  const [mine, setMine] = useState(false);
  const ws = useRef<WebSocket | null>(null);
  const owner = tab.id.startsWith('owner:');
  const control = owner || mine;

  useEffect(() => {
    let closed = false;
    void api<{ ticket: string }>('/browser/ticket', { method: 'POST' }).then(({ ticket }) => {
      if (closed) return;
      const s = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/browser/live?ticket=${encodeURIComponent(ticket)}&tab=${encodeURIComponent(tab.id)}`);
      s.onmessage = (e) => {
        const m = JSON.parse(String(e.data)) as { t: string; jpeg: string; width: number; height: number };
        if (m.t === 'frame') setFrame({ src: `data:image/jpeg;base64,${m.jpeg}`, w: m.width, h: m.height });
      };
      ws.current = s;
    });
    return () => {
      closed = true;
      ws.current?.close();
    };
  }, [tab.id]);

  const send = (m: object) => ws.current?.readyState === WebSocket.OPEN && ws.current.send(JSON.stringify(m));
  const at = (e: MouseEvent<HTMLImageElement> | WheelEvent<HTMLImageElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * (frame?.w ?? r.width), y: ((e.clientY - r.top) / r.height) * (frame?.h ?? r.height) };
  };
  const KEYS: Record<string, string> = { Enter: 'Enter', Backspace: 'Backspace', Delete: 'Delete', Tab: 'Tab', Escape: 'Escape', ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown', ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight', PageUp: 'PageUp', PageDown: 'PageDown', Home: 'Home', End: 'End' };
  const onKey = (e: KeyboardEvent<HTMLImageElement>) => {
    if (!control || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    if (KEYS[e.key]) send({ t: 'key', key: e.key === 'Tab' && e.shiftKey ? 'Shift+Tab' : KEYS[e.key] });
    else if (e.key.length === 1) send(e.key === ' ' ? { t: 'key', key: 'Space' } : { t: 'type', text: e.key });
  };

  return (
    <div className="card robot-live">
      <div className="row">
        <span className="muted small grow">{owner ? 'Your tab: log in, scan the QR code, then press "I\'m logged in — check".' : control ? 'You are in control: the agent waits.' : `${tab.agentName ?? 'The agent'} is working. Take control to click or type yourself.`}</span>
        {!owner &&
          (mine ? (
            <button onClick={() => (send({ t: 'give' }), setMine(false))}>Give back</button>
          ) : (
            <button className="secondary" onClick={() => (send({ t: 'take' }), setMine(true))}>
              Take control
            </button>
          ))}
      </div>
      {frame ? (
        <img
          src={frame.src}
          alt="Live view of the robot browser"
          tabIndex={0}
          className={control ? 'control' : ''}
          onClick={(e) => control && send({ t: 'click', ...at(e) })}
          onWheel={(e) => control && send({ t: 'scroll', dy: Math.round(e.deltaY), ...at(e) })}
          onKeyDown={onKey}
        />
      ) : (
        <p className="muted small">Waiting for the first frame…</p>
      )}
      {control && (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            if (text) send({ t: 'type', text });
            setText('');
          }}
        >
          {/* мой ввод не логируется ни здесь, ни на сервере */}
          <input className="grow" value={text} onChange={(e) => setText(e.target.value)} placeholder="Type into the page" autoComplete="off" aria-label="Type into the page" />
          <button type="submit" className="secondary">
            Type
          </button>
          <button type="button" className="secondary" onClick={() => send({ t: 'key', key: 'Enter' })}>
            Enter
          </button>
          <button type="button" className="secondary" onClick={() => send({ t: 'key', key: 'Backspace' })} aria-label="Backspace">
            ⌫
          </button>
        </form>
      )}
    </div>
  );
}

/** Шаги агента в браузере по задачам; скриншоты — по нажатию. */
function Replay({ task }: { task?: string | undefined }) {
  const { data, reload } = useApi<Step[]>(task ? `/browser/steps?task=${encodeURIComponent(task)}&limit=500` : '/browser/steps?limit=300');
  const [open, setOpen] = useState<string | null>(task ?? null);
  const [shots, setShots] = useState<Set<string>>(new Set());
  useLive((d) => d.type === 'approval.updated' && reload());
  if (!data?.length) return null;
  const groups = new Map<string, Step[]>();
  for (const s of data) groups.set(s.taskId ?? s.jobId, [...(groups.get(s.taskId ?? s.jobId) ?? []), s]);
  return (
    <div className="group">
      <h2 className="group-head">Replay</h2>
      <ul className="list">
        {[...groups.entries()].reverse().map(([key, steps]) => (
          <li key={key} className="card">
            <button className="row link" onClick={() => setOpen(open === key ? null : key)}>
              <strong className="grow ellipsis">{steps[0]!.taskId ? <a href={`#/task/${steps[0]!.taskId}`}>task</a> : 'chat'} · {steps.length} steps</strong>
              <span className="muted small">{time(steps[0]!.at)}</span>
            </button>
            {open === key && (
              <ol className="steps small">
                {steps.map((s) => (
                  <li key={s.id} className={s.result.startsWith('denied') || s.result.startsWith('error') ? 'error' : ''}>
                    <span className="muted">{hms(s.at)}</span> {s.tool.replace('browser_', '')}
                    {s.target && <> · {s.target}</>} · <span className="muted">{s.result}</span>
                    {s.shot &&
                      (shots.has(s.shot) ? (
                        <Shot id={s.shot} alt={`Screenshot after ${s.tool}`} />
                      ) : (
                        <button className="link" onClick={() => setShots((x) => new Set([...x, s.shot!]))}>
                          screenshot
                        </button>
                      ))}
                  </li>
                ))}
              </ol>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

