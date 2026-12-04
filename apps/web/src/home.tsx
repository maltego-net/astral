// Home: главный вопрос — «нужен ли я кому-то и чем занята команда». Сверху «ждёт тебя» (крупнее всего) и движки,
// затем команда полосой зверьков (лицо продукта), внизу — что сделано за ночь и заметки из Dura.
// Только существующие эндпоинты; решения по одобрениям — те же, что в Inbox (expectHash по тому, что на экране).
import { useState, type ReactNode } from 'react';
import type { Approval } from '@kityz/core';
import { api, upsert, useApi, useLive, type AgentView, type EngineView, type Task } from './api.ts';
import { Pending, inReview } from './approvals.tsx';
import { CREW_GROUPS, crewState } from './agentState.ts';
import { AgentMark } from './entities/AgentMark.tsx';
import { Entity } from './entities/Entity.tsx';
import { agentLabel } from './entities/agents.ts';
import { overnightSince } from './seen.ts';
import { useTaskActions } from './taskActions.ts';
import { LearnWidget, MoneyWidget, Panel, TodayWidget, WeatherWidget } from './homeWidgets.tsx';

const ENGINE: Record<string, string> = { claude: 'Claude', codex: 'Codex' };
const hhmm = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const agentTask = (t: Task) => t.assignee !== 'me' && !t.id.startsWith('chat-');

/**
 * Одобрить прямо в строке можно только то, что строка показывает целиком: разрешение на команду и простой запрос
 * без деталей. Пуш (класс A), план, правка vault, финальное действие браузера, вопрос — только в полной карточке.
 */
function inline(a: Approval): boolean {
  if (a.kind === 'approval') return a.cls !== 'A' && !a.execute && !a.details && !a.options;
  if (a.kind !== 'permission') return false;
  // сводка команды в тексте обрезана политикой (300 знаков): длинная — смотреть целиком в карточке
  let command: unknown;
  try {
    command = (JSON.parse(a.details ?? '{}') as { input?: { command?: unknown } }).input?.command;
  } catch {
    return false;
  }
  return typeof command !== 'string' || a.text.includes(command);
}

function greeting(d = new Date()): string {
  const h = d.getHours();
  return h < 5 ? 'Good night' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}

function Row({ agent, title, sub, href, children }: { agent: string; title: ReactNode; sub: ReactNode; href?: string; children?: ReactNode }) {
  const text = (
    <span className="home-text">
      <span className="home-title ellipsis">{title}</span>
      <span className="muted small ellipsis">{sub}</span>
    </span>
  );
  return (
    <div className="home-row">
      <AgentMark agent={agent} size={28} />
      {href ? (
        <a className="home-main" href={href}>
          {text}
        </a>
      ) : (
        <span className="home-main">{text}</span>
      )}
      {children && <span className="home-actions">{children}</span>}
    </div>
  );
}

function ApprovalRow({ a }: { a: Approval }) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<'approve' | 'deny' | null>(null);
  const send = (decision: 'approve' | 'deny') =>
    api(`/approvals/${a.id}/answer`, { method: 'POST', body: { decision, ...(a.kind === 'permission' && { scope: 'once' }), expectHash: a.detailsHash } }).then(
      () => setDone(decision),
      (e: Error) => setError(e.message),
    );
  // ответ ушёл: галочка рисуется, строка уезжает (Home убирает её из списка с задержкой — см. approval.updated)
  return (
    <li className={done ? 'resolving' : undefined}>
      <Row agent={a.agent} title={a.text} sub={`${agentLabel(a.agent)} · ${a.reason ?? a.category ?? a.kind}`}>
        {done ? (
          done === 'approve' ? (
            <span className="check" role="img" aria-label="Approved">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                <path d="M5 12.5l4.5 4.5L19 7.5" />
              </svg>
            </span>
          ) : (
            <span className="muted small">Denied</span>
          )
        ) : inline(a) && !open ? (
          <>
            <button className="small primary" onClick={() => void send('approve')}>
              {a.kind === 'permission' ? 'Allow once' : 'Approve'}
            </button>
            <button className="small secondary" onClick={() => void send('deny')}>
              Deny
            </button>
          </>
        ) : (
          <button className={`small ${open ? 'secondary' : 'primary'}`} aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? 'Close' : a.kind === 'question' ? 'Answer' : 'Review'}
          </button>
        )}
      </Row>
      {open && <Pending a={a} agent={agentLabel(a.agent)} focused={false} />}
      {error && <p className="error small">{error}</p>}
    </li>
  );
}

function ReviewRow({ t, actions }: { t: Task; actions: ReturnType<typeof useTaskActions> }) {
  return (
    <li>
      <Row agent={t.assignee} title={t.title} sub={`${agentLabel(t.assignee)} · ready for review`} href={`#/task/${t.id}`}>
        <button className="small primary" onClick={() => void actions.accept(t)}>
          Accept
        </button>
        <button className="small secondary" onClick={() => actions.giveBack(t)}>
          Send back
        </button>
      </Row>
    </li>
  );
}

/** Команда полосой: каждый агент — зверёк, что делает сейчас и над какой задачей. Ведёт в чат с ним. */
function CrewStrip({ agents, approvals }: { agents: AgentView[] | null; approvals: Approval[] }) {
  if (!agents) return <p className="muted small">Loading…</p>;
  const waiting = agents.filter((a) => crewState(a, approvals.some((approval) => approval.agent === a.id)) === 'Waiting for me').length;
  return (
    <div className="crew-strip-wrap">
      <p className="muted small">{waiting} waiting for me</p>
      <div className="crew-strip-groups">
        {CREW_GROUPS.map((group) => (
          <section className="crew-strip-group" key={group.name}>
            <h3>{group.name}</h3>
            <ul className="crew-strip">
              {group.ids.map((id) => {
                const a = agents.find((item) => item.id === id);
                if (!a) return null;
                const state = crewState(a, approvals.some((approval) => approval.agent === a.id));
                return <li key={id}><a className="crew-compact" data-agent={id} data-state={state.split(' ')[0]!.toLowerCase()} data-working={state === 'Working' || undefined} href={`#/chat/${id}`} aria-label={`${agentLabel(id)}: ${state}`}>
                  <span className="crew-compact-avatar"><Entity agent={id} size={44} /><span className="crew-state-dot" /></span>
                  <span>{agentLabel(id)}</span>
                  <span className="muted small">{state}</span>
                </a></li>;
              })}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}

function Limits({ engines }: { engines: EngineView[] | null }) {
  if (!engines) return <p className="muted small">Loading…</p>;
  return (
    <ul className="home-limits">
      {engines.map((e) => {
        const lanes = Object.values(e.slots);
        const used = lanes.reduce((n, l) => n + l.used, 0);
        const total = Math.max(1, lanes.reduce((n, l) => n + l.total, 0));
        const limited = e.state === 'exhausted';
        return (
          <li key={e.engine}>
            <div className="row">
              <strong>{ENGINE[e.engine] ?? e.engine}</strong>
              <span className={`small ${limited ? 'warn' : 'muted'}`}>
                {limited ? `limit${e.resetAt ? `, resets ${hhmm(e.resetAt)}` : ''}` : e.state === 'low' ? 'running low' : 'available'} · {used}/{total} busy
              </span>
            </div>
            <span className={`meter ${limited ? 'warn' : ''}`} role="img" aria-label={`${used} of ${total} slots busy`}>
              <span style={{ width: `${limited ? 100 : Math.round((used / total) * 100)}%` }} />
            </span>
          </li>
        );
      })}
    </ul>
  );
}

interface WidgetDef {
  id: string;
  title: string;
  desc: string;
  /** full — во всю ширину, half — половина на широком экране (на телефоне все во всю ширину). */
  size: 'full' | 'half';
  /** Интеграция, без которой виджета нет (выключена — виджет предлагает её включить). */
  needs?: string;
  render: () => ReactNode;
}
interface LayoutItem {
  id: string;
  on: boolean;
}
interface IntegrationView {
  id: string;
  enabled: boolean;
}
/** Сохранённая раскладка + новые виджеты в конец (включёнными); неизвестные id (удалённые виджеты) выпадают. */
export function mergeLayout(saved: LayoutItem[] | null, ids: string[]): LayoutItem[] {
  const out = (saved ?? []).filter((x) => ids.includes(x.id));
  for (const id of ids) if (!out.some((x) => x.id === id)) out.push({ id, on: true });
  return out;
}
const Chevron = ({ dir }: { dir: 'up' | 'down' }) => (
  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={dir === 'up' ? 'm6 15 6-6 6 6' : 'm6 9 6 6 6-6'} />
  </svg>
);

export function Home() {
  const approvals = useApi<Approval[]>('/approvals?status=pending');
  const tasks = useApi<Task[]>('/tasks');
  const agents = useApi<AgentView[]>('/agents');
  const engines = useApi<EngineView[]>('/engines');
  const [error, setError] = useState<string | null>(null);
  const actions = useTaskActions(setError);
  useLive((d) => {
    if (d.type === 'approval.updated') {
      const pending = d.data.status === 'pending';
      const apply = () => approvals.setData((list) => [...(list ?? []).filter((a) => a.id !== d.data.id), ...(pending ? [d.data] : [])]);
      // отвеченное уходит не сразу: строка успевает показать галочку и уехать
      if (pending) apply();
      else setTimeout(apply, 900);
    }
    if (d.type === 'task.updated') tasks.setData((list) => upsert(list, d.data));
    if (d.type === 'agent.updated') agents.setData((list) => upsert(list, d.data));
    if (d.type === 'engine.updated') engines.setData(d.data);
  });

  const all = (tasks.data ?? []).filter(agentTask);
  const review = inReview(tasks.data);
  const pending = approvals.data ?? [];
  const waiting = pending.length + review.length;
  const since = overnightSince();
  const overnightAll = all.filter((t) => t.status === 'done' && Date.parse(t.updatedAt) > since).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const overnight = overnightAll.slice(0, 4);
  const duraAll = all.filter((t) => t.assignee === 'life' && t.title.startsWith('Triage')).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const dura = duraAll.slice(0, 4);
  const today = new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });

  const working = agents.data?.filter((a) => crewState(a, pending.some((approval) => approval.agent === a.id)) === 'Working').length ?? 0;

  const integ = useApi<IntegrationView[]>('/integrations');
  const saved = useApi<LayoutItem[] | null>('/home-layout');
  const [editing, setEditing] = useState(false);

  // все виджеты Home; needs — интеграция, без которой виджет не показывается
  const defs: WidgetDef[] = [
    {
      id: 'needs', title: 'Needs you', desc: 'Approvals and finished work waiting for you', size: 'half',
      render: () => (
        <Panel title="Needs you" count={waiting} act link={['#/approvals', 'Inbox']}>
          {waiting ? (
            <ul className="home-list">
              {pending.map((a) => (
                <ApprovalRow key={a.id} a={a} />
              ))}
              {review.map((t) => (
                <ReviewRow key={t.id} t={t} actions={actions} />
              ))}
            </ul>
          ) : (
            <p className="muted">Nobody is waiting for you.</p>
          )}
        </Panel>
      ),
    },
    {
      id: 'engines', title: 'Engines', desc: 'Claude and Codex: limits and busy slots', size: 'half',
      render: () => (
        <Panel title="Engines" link={['#/system/activity/engines', 'Activity']}>
          <Limits engines={engines.data} />
        </Panel>
      ),
    },
    { id: 'today', title: 'Today', desc: 'Next event and the tasks for today', size: 'half', render: () => <TodayWidget /> },
    { id: 'weather', title: 'Weather', desc: 'Now, the next hours and tomorrow', size: 'half', needs: 'weather', render: () => <WeatherWidget /> },
    {
      id: 'crew', title: 'Crew', desc: 'Every agent and what it is doing', size: 'full',
      render: () => (
        <Panel title="Crew" sub={agents.data ? `${working} working · ${agents.data.length} total` : undefined} link={['#/team', 'Crew']}>
          <CrewStrip agents={agents.data} approvals={pending} />
        </Panel>
      ),
    },
    { id: 'learn', title: 'Learn', desc: 'Cards to review today', size: 'half', render: () => <LearnWidget /> },
    { id: 'money', title: 'Money', desc: 'This week against your limit', size: 'half', render: () => <MoneyWidget /> },
    {
      id: 'overnight', title: 'Overnight', desc: 'What the crew finished while you were away', size: 'half',
      render: () => (
        <Panel title="Overnight" count={overnightAll.length} link={['#/board', 'Board']}>
          {overnight.length ? (
            <ul className="home-list">
              {overnight.map((t) => (
                <li key={t.id}>
                  <Row agent={t.assignee} title={t.title} sub={`${agentLabel(t.assignee)} · ${hhmm(t.updatedAt)}`} href={`#/task/${t.id}`} />
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">Nothing finished since you were last here.</p>
          )}
        </Panel>
      ),
    },
    {
      id: 'dura', title: 'From Dura', desc: 'Notes you captured and how Life filed them', size: 'half',
      render: () => (
        <Panel title="From Dura" count={duraAll.length}>
          {dura.length ? (
            <ul className="home-list">
              {dura.map((t) => (
                <li key={t.id}>
                  <Row agent="life" title={t.title} sub={`Life · ${new Date(t.createdAt).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' })}`} href={`#/task/${t.id}`}>
                    <span className="muted small">{t.status === 'done' ? 'filed' : t.status.replace('_', ' ')}</span>
                  </Row>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">Notes you capture in Dura come here every 10 minutes. Life files them.</p>
          )}
        </Panel>
      ),
    },
  ];
  const layout = mergeLayout(saved.data ?? null, defs.map((w) => w.id));
  const integOn = (w: WidgetDef) => !w.needs || !!integ.data?.some((i) => i.id === w.needs && i.enabled);
  const byId = new Map(defs.map((w) => [w.id, w]));
  const shown = layout.filter((x) => x.on && integOn(byId.get(x.id)!)).map((x) => byId.get(x.id)!);
  const hidden = layout.filter((x) => !x.on || !integOn(byId.get(x.id)!)).map((x) => byId.get(x.id)!);
  const save = (next: LayoutItem[]) => {
    saved.setData(next);
    void api('/home-layout', { method: 'PUT', body: next }).catch((e: Error) => setError(e.message));
  };
  /** Поменять местами с соседним видимым виджетом (скрытые в порядке не мешают). */
  const move = (id: string, dir: -1 | 1) => {
    const order = shown.map((w) => w.id);
    const other = order[order.indexOf(id) + dir];
    if (!other) return;
    const next = [...layout];
    const a = next.findIndex((x) => x.id === id);
    const b = next.findIndex((x) => x.id === other);
    [next[a], next[b]] = [next[b]!, next[a]!];
    save(next);
  };
  const setOn = (id: string, on: boolean) => save(layout.map((x) => (x.id === id ? { ...x, on } : x)));

  return (
    <div className={`home${editing ? ' editing' : ''}`}>
      <header className="home-hello">
        <div className="grow">
          <h1>{greeting()}</h1>
          <p className="muted">
            {today} ·{' '}
            {waiting ? (
              <a className="attn" href="#/approvals">
                {waiting} {waiting === 1 ? 'thing needs' : 'things need'} you
              </a>
            ) : (
              'nothing needs you'
            )}
          </p>
        </div>
        <button type="button" className={`small ${editing ? 'primary' : 'secondary'} home-edit`} aria-pressed={editing} onClick={() => setEditing(!editing)}>
          {editing ? 'Done' : 'Edit'}
        </button>
      </header>
      {error && <p className="error small">{error}</p>}
      {editing && <p className="muted small home-edit-hint">Move widgets with the arrows, hide what you do not need, add more below.</p>}
      <div className="home-grid">
        {shown.map((w, i) => (
          <div key={w.id} className={`w w-${w.size}`}>
            {editing && (
              <div className="w-tools">
                <span className="grow ellipsis">{w.title}</span>
                <button type="button" className="icon-btn" aria-label={`Move ${w.title} up`} disabled={i === 0} onClick={() => move(w.id, -1)}>
                  <Chevron dir="up" />
                </button>
                <button type="button" className="icon-btn" aria-label={`Move ${w.title} down`} disabled={i === shown.length - 1} onClick={() => move(w.id, 1)}>
                  <Chevron dir="down" />
                </button>
                <button type="button" className="small secondary w-hide" onClick={() => setOn(w.id, false)}>
                  Hide
                </button>
              </div>
            )}
            <div className="w-body" inert={editing}>
              {w.render()}
            </div>
          </div>
        ))}
      </div>
      {editing && (
        <section className="panel home-add" aria-label="More widgets">
          <header className="panel-head">
            <h2>More widgets</h2>
            <button type="button" className="link small panel-link" onClick={() => save(defs.map((w) => ({ id: w.id, on: true })))}>
              Reset layout
            </button>
          </header>
          {hidden.length === 0 && <p className="muted small">Every widget is on Home.</p>}
          <ul className="home-add-list">
            {hidden.map((w) => {
              const off = !integOn(w);
              return (
                <li key={w.id}>
                  <span className="grow">
                    <strong>{w.title}</strong>
                    <span className="muted small">{off ? `Turn on ${w.title} in Integrations first` : w.desc}</span>
                  </span>
                  {off ? (
                    <a className="button small" href="#/system/integrations">
                      Integrations
                    </a>
                  ) : (
                    <button type="button" className="small primary" onClick={() => setOn(w.id, true)}>
                      Add
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}
