// Доска задач (канбан) и экран задачи (раздел 9). Перенос — меню «Переместить»; на ПК с мышью ещё и перетаскивание
// (на телефоне drag-and-drop ненадёжен — там только меню).
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { Approval, Severity, TaskStatus } from '@kityz/core';
import { api, useApi, useLive, type AgentView, type Job, type Machine, type Message, type Task } from './api.ts';
import { BinaryFiles } from './screens.tsx';
import { agentLabel } from './entities/agents.ts';
import { AgentMark } from './entities/AgentMark.tsx';
import { useTaskActions, type TaskActions } from './taskActions.ts';
import { pointer } from './cats/clock.ts';

const COLUMNS: [TaskStatus, string][] = [
  ['backlog', 'Backlog'],
  ['in_progress', 'In progress'],
  ['blocked', 'Blocked'],
  ['review', 'In review'],
  ['done', 'Done'],
];
const ENGINE = { claude: 'Claude', codex: 'Codex' } as const;
const JOB_RU: Record<string, string> = { queued: 'queued', running: 'running', done: 'done', failed: 'failed', cancelled: 'cancelled', limit: 'limit', waiting_approval: 'waiting for you' };
const KIND_RU: Record<string, string> = { continuation: 'continuation', answer: 'after answer', plan: 'plan', coordinate: 'coordination', final: 'wrap-up' };
const SEVERITIES: Severity[] = ['critical', 'high', 'medium', 'low', 'info'];
const APPROVAL_RU: Record<string, string> = { pending: 'pending', answered: 'answered', approved: 'approved', denied: 'denied', expired: 'expired', cancelled: 'cancelled' };

function TaskActions({ t, actions }: { t: Task; actions: TaskActions }) {
  return (
    <div className="row small">
      {t.status === 'backlog' && t.assignee !== 'me' && (
        <button className="small" onClick={() => void actions.run(t)}>
          Run
        </button>
      )}
      {t.status === 'review' && (
        <>
          <button className="small" onClick={() => void actions.accept(t)}>
            Accept
          </button>
          <button className="small secondary" onClick={() => actions.giveBack(t)}>
            Send back
          </button>
        </>
      )}
      {t.status === 'done' && t.branch && (
        <button className="small secondary" title="Pressing it is your approval; the runner pushes without force" onClick={() => void actions.push(t)}>
          Push branch
        </button>
      )}
      <select className="move" value="" aria-label="Move" onChange={(e) => e.target.value && void actions.move(t, e.target.value as TaskStatus)}>
        <option value="">Move to…</option>
        {[...COLUMNS, ['cancelled', 'Cancel'] as const]
          .filter(([s]) => s !== t.status)
          .map(([s, label]) => (
            <option key={s} value={s}>
              {label}
            </option>
          ))}
      </select>
    </div>
  );
}

/** Через сколько стартовать: «Сейчас» — сразу Run, остальное — startAt (оркестратор сам поставит в очередь). */
const STARTS: [string, number | null][] = [
  ['Now', 0],
  ['In 30 min', 30],
  ['In 1 h', 60],
  ['In 3 h', 180],
  ['Pick time', null],
];
const pad = (n: number) => String(n).padStart(2, '0');
const localInput = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
export const startLabel = (iso: string) => new Date(iso).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' });

/** Задача агенту с доски: промпт, агент, репозиторий (или ответ в чате) и когда начать. */
function AgentTaskSheet({ agents, onClose, onError }: { agents: AgentView[]; onClose: () => void; onError: (e: string | null) => void }) {
  const { data: machines } = useApi<Machine[]>('/machines');
  const [agent, setAgent] = useState(agents[0]?.id ?? '');
  const [prompt, setPrompt] = useState('');
  const [target, setTarget] = useState(''); // "<machineId>\n<root>"
  const [start, setStart] = useState<number | null>(0);
  const [at, setAt] = useState(() => localInput(new Date(Date.now() + 60 * 60_000)));
  const [error, setError] = useState<string | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => dialog.current?.showModal(), []);
  const roots = (machines ?? []).filter((m) => m.online).flatMap((m) => m.roots.map((r) => [m.id, r] as const));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const when = start === null ? new Date(at) : new Date(Date.now() + start * 60_000);
    if (start === null && !(when.getTime() > Date.now())) return setError('Pick a time in the future');
    const [machineId, repoPath] = target.split('\n');
    const title = prompt.trim().split('\n')[0]!.slice(0, 120);
    try {
      const t = await api<Task>('/tasks', {
        method: 'POST',
        // Lead получает эпик: план → «Approve plan» → подзадачи стартуют сами по зависимостям
        body: { title, details: prompt.trim(), assignee: agent, ...(agent === 'lead' && { kind: 'epic' as const }), ...(machineId && repoPath && { target: { machineId, repoPath } }), ...(start !== 0 && { startAt: when.toISOString() }) },
      });
      if (start === 0) await api(`/tasks/${t.id}/run`, { method: 'POST' });
      onError(null);
      dialog.current?.close();
    } catch (err) {
      setError((err as Error).message);
    }
  };
  return (
    <dialog ref={dialog} className="sheet" onClose={onClose} aria-label="Task for an agent">
      <form className="stack" onSubmit={submit}>
        <span className="group-head">Task for an agent</span>
        <select value={agent} onChange={(e) => setAgent(e.target.value)} aria-label="Agent">
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              {agentLabel(a.id)} — {a.role}
            </option>
          ))}
        </select>
        <textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="Prompt: what to do, where, what the result is. The first line becomes the title." aria-label="Prompt" rows={8} required autoFocus />
        <select value={target} onChange={(e) => setTarget(e.target.value)} aria-label="Repository">
          <option value="">No repository (answer in chat)</option>
          {roots.map(([m, r]) => (
            <option key={`${m}${r}`} value={`${m}\n${r}`}>
              {m}: {r}
            </option>
          ))}
        </select>
        <div className="sheet-field">
          <span className="group-head">Start</span>
          <div className="chips" role="radiogroup" aria-label="Start">
            {STARTS.map(([label, m]) => (
              <button key={label} type="button" role="radio" aria-checked={start === m} className={`chip${start === m ? ' on' : ''}`} onClick={() => setStart(m)}>
                {label}
              </button>
            ))}
          </div>
          {start === null && <input type="datetime-local" value={at} min={localInput(new Date())} onChange={(e) => setAt(e.target.value)} aria-label="Start at" required />}
        </div>
        {error && <p className="error small">{error}</p>}
        <div className="row">
          <button type="submit" disabled={!prompt.trim() || !agent}>
            {start === 0 ? 'Start now' : 'Schedule'}
          </button>
          <button type="button" className="secondary" onClick={() => dialog.current?.close()}>
            Cancel
          </button>
        </div>
      </form>
    </dialog>
  );
}

function useTasks() {
  const { data, setData } = useApi<Task[]>('/tasks');
  useLive((d) => d.type === 'task.updated' && setData((list) => (list ? [d.data, ...list.filter((t) => t.id !== d.data.id)] : list)));
  return data;
}

export function Board() {
  const tasks = useTasks();
  const { data: agents } = useApi<AgentView[]>('/agents');
  const [agent, setAgent] = useState('');
  const [repo, setRepo] = useState('');
  const [mine, setMine] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const actions = useTaskActions(setError);
  // перетаскивание: что тащим, над какой колонкой, какая карточка только что приземлилась (импульс, когда сервер её перенёс)
  const [drag, setDrag] = useState<string | null>(null);
  const [over, setOver] = useState<TaskStatus | null>(null);
  const [landed, setLanded] = useState<{ id: string; status: TaskStatus } | null>(null);
  const drop = (status: TaskStatus) => {
    const t = tasks?.find((x) => x.id === drag);
    setDrag(null);
    setOver(null);
    if (t && t.status !== status) setLanded({ id: t.id, status }), void actions.move(t, status);
  };
  const name = (a: string) => (a === 'me' ? 'me' : agents?.some((x) => x.id === a) ? agentLabel(a) : a);
  const repos = [...new Set((tasks ?? []).flatMap((t) => (t.target ? [t.target.repoPath] : [])))];
  const shown = (tasks ?? []).filter((t) => (mine || t.assignee !== 'me') && (!agent || t.assignee === agent) && (!repo || t.target?.repoPath === repo));
  const kids = (id: string) => (tasks ?? []).filter((t) => t.parentId === id && t.status !== 'cancelled');

  return (
    <section className="board-screen">
      <header className="screen-head title-row">
        <div>
          <h1>Board</h1>
          <div className="row muted small">
            <span>Tasks of the team and mine</span>
            <a href="#/tasks" className="link">
              List view →
            </a>
          </div>
        </div>
        <button className="primary" onClick={() => setAdding(true)} disabled={!agents?.length}>
          New task
        </button>
      </header>
      <div className="filters">
        <div className="chips agent-chips" role="group" aria-label="Filter by agent">
          <button className={`chip ${agent ? '' : 'active'}`} aria-pressed={!agent} onClick={() => setAgent('')}>
            Everyone
          </button>
          {agents?.map((a) => (
            <button key={a.id} className={`chip ${agent === a.id ? 'active' : ''}`} aria-pressed={agent === a.id} onClick={() => setAgent(agent === a.id ? '' : a.id)}>
              <i className="tint-dot" data-agent={a.id} aria-hidden="true" />
              {agentLabel(a.id)}
            </button>
          ))}
        </div>
        {repos.length > 1 && (
          <select value={repo} onChange={(e) => setRepo(e.target.value)} aria-label="Filter by repository">
            <option value="">all repositories</option>
            {repos.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        )}
        <button className={`chip ${mine ? 'active' : ''}`} onClick={() => setMine(!mine)}>
          My to-dos
        </button>
      </div>
      {adding && agents && <AgentTaskSheet agents={agents} onClose={() => setAdding(false)} onError={setError} />}
      {error && <p className="error">{error}</p>}
      <div className="board">
        {COLUMNS.map(([status, label]) => {
          const col = shown.filter((t) => t.status === status);
          return (
            <div
              key={status}
              className={`column${over === status ? ' over' : ''}`}
              onDragOver={(e) => drag && (e.preventDefault(), over !== status && setOver(status))}
              onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setOver(null)}
              onDrop={(e) => (e.preventDefault(), drop(status))}
            >
              <div className="column-head">
                <span>{label}</span>
                <span className="panel-count">{col.length}</span>
              </div>
              {col.map((t) => {
                const sub = kids(t.id);
                return (
                  <div
                    key={t.id}
                    className={`card task-card${drag === t.id ? ' dragging' : ''}${landed?.id === t.id && landed.status === t.status ? ' landed' : ''}`}
                    draggable={pointer.fine}
                    onDragStart={(e) => (e.dataTransfer.setData('text/plain', t.id), (e.dataTransfer.effectAllowed = 'move'), setDrag(t.id))}
                    onDragEnd={() => (setDrag(null), setOver(null))}
                    onAnimationEnd={(e) => e.animationName === 'land' && setLanded(null)}
                  >
                    <a href={`#/task/${t.id}`} className="title">
                      {t.title}
                    </a>
                    <div className="muted small card-who">
                      {t.assignee !== 'me' && <AgentMark agent={t.assignee} size={16} />}
                      {name(t.assignee)}
                      {t.currentEngine && ` · ${ENGINE[t.currentEngine]}`}
                      {sub.length > 0 && ` · ${sub.filter((x) => x.status === 'done').length}/${sub.length}`}
                      {t.priority !== 'normal' && ` · ${t.priority}`}
                    </div>
                    {t.startAt && <div className="small wait-reason">Starts {startLabel(t.startAt)}</div>}
                    {t.blockedReason && <div className="small wait-reason">Waiting: {t.blockedReason}</div>}
                    <TaskActions t={t} actions={actions} />
                  </div>
                );
              })}
              {!col.length && <div className="column-empty muted small">Nothing here</div>}
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function TaskView({ id }: { id: string }) {
  const { data: task, setData } = useApi<Task>(`/tasks/${id}`);
  const tasks = useTasks();
  const jobs = useApi<Job[]>(`/tasks/${id}/jobs`);
  const approvals = useApi<Approval[]>(`/tasks/${id}/approvals`);
  const messages = useApi<Message[]>(`/tasks/${id}/messages`);
  const browserSteps = useApi<unknown[]>(`/browser/steps?task=${id}&limit=1`);
  const { data: agents } = useApi<AgentView[]>('/agents');
  const [stat, setStat] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const actions = useTaskActions(setError);
  const { data: subs, reload: reloadSubs } = useApi<Task[]>(`/tasks?parentId=${id}`);
  useLive((d) => {
    if (d.type === 'task.updated' && d.data.id === id) setData(d.data);
    if (d.type === 'task.updated' && d.data.parentId === id) reloadSubs();
    if (d.type === 'job.updated' && d.data.taskId === id) jobs.reload();
    if (d.type === 'approval.updated') approvals.reload();
    if (d.type === 'message.created' && d.data.taskId === id) messages.reload();
  });
  if (!task) return <p className="muted">…</p>;
  const name = (a: string) => (a === 'me' ? 'me' : agents?.some((x) => x.id === a) ? agentLabel(a) : a);
  const sub = (subs ?? []).slice().reverse();
  const epic = task?.kind === 'epic';
  const titleOf = (tid: string) => sub.find((t) => t.id === tid)?.title ?? tid;
  const parent = task.parentId ? tasks?.find((t) => t.id === task.parentId) : null;
  const loadStat = () => api<{ stat: string }>(`/tasks/${id}/diffstat`).then((r) => setStat(r.stat || '(no changes)'), (e: Error) => setStat(`failed: ${e.message}`));

  return (
    <section className="task-view">
      <h1>{task.title}</h1>
      <div className="muted small">
        {name(task.assignee)} · {COLUMNS.find(([s]) => s === task.status)?.[1] ?? task.status}
        {task.currentEngine && ` · ${ENGINE[task.currentEngine]}`}
        {task.target && ` · ${task.target.machineId}: ${task.target.repoPath}`}
        {parent && (
          <>
            {' · epic '}
            <a href={`#/task/${parent.id}`}>{parent.title}</a>
          </>
        )}
      </div>
      {task.blockedReason && <div className="small wait-reason">Waiting: {task.blockedReason}</div>}
      {task.strong && task.strongReasons && <div className="small"><span className="tag">Strong task</span> {task.strongReasons.join(', ')}</div>}
      {task.details && <p className="pre">{task.details}</p>}
      {!!browserSteps.data?.length && (
        <a className="small" href={`#/system/robot/${id}`}>
          Robot browser replay →
        </a>
      )}
      <TaskActions t={task} actions={actions} />
      {task.status === 'done' && task.branch && <BinaryFiles files={jobs.data?.findLast((j) => j.binaries)?.binaries} />}
      {epic && task.status !== 'done' && task.status !== 'cancelled' && (
        <button className="danger" onClick={() => confirm('Stop the epic? All unfinished subtasks are cancelled.') && void actions.move(task, 'cancelled')}>
          Stop epic
        </button>
      )}
      {error && <p className="error">{error}</p>}
      {epic && <EpicPlan id={id} />}

      {sub.length > 0 && (
        <>
          <h3>
            Subtasks {sub.filter((t) => t.status === 'done' || (epic && t.status === 'review')).length}/{sub.filter((t) => t.status !== 'cancelled' && t.status !== 'proposed').length}
          </h3>
          {epic && <progress max={Math.max(1, sub.filter((t) => t.status !== 'cancelled' && t.status !== 'proposed').length)} value={sub.filter((t) => t.status === 'done' || t.status === 'review').length} />}
          <ul className="list">
            {sub.map((t) => (
              <li key={t.id} className={`card task status-${t.status}`}>
                <a href={`#/task/${t.id}`} className="grow">
                  <div className="ellipsis">{t.title}</div>
                  <div className="muted small ellipsis">
                    {name(t.assignee)}
                    {t.dependsOn.length > 0 && ` · after: ${t.dependsOn.map(titleOf).join(', ')}`}
                    {t.blockedReason && ` · ${t.blockedReason}`}
                  </div>
                </a>
                <span className="muted small">{t.status === 'proposed' ? 'proposed' : (COLUMNS.find(([s]) => s === t.status)?.[1] ?? t.status)}</span>
              </li>
            ))}
          </ul>
        </>
      )}

      {task.branch && (
        <>
          <h3>Branch</h3>
          <div className="row small">
            <code>{task.branch}</code>
            <button className="link" onClick={() => void loadStat()}>
              diff --stat
            </button>
          </div>
          {stat && <pre className="stat">{stat}</pre>}
        </>
      )}

      {!!jobs.data?.length && (
        <>
          <h3>Runs</h3>
          <ul className="list">
            {jobs.data.map((j) => (
              <li key={j.id} className="card task">
                <a href={`#/jobs/${j.id}`} className="grow">
                  {j.engine ? ENGINE[j.engine] : '—'} · {JOB_RU[j.status] ?? j.status}
                  {j.kind !== 'run' && <span className="muted"> · {KIND_RU[j.kind] ?? j.kind}</span>}
                  {j.note && <span className="muted"> · sent back: {j.note}</span>}
                </a>
                <span className="muted small">{new Date(j.createdAt).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' })}</span>
              </li>
            ))}
          </ul>
        </>
      )}

      <Findings id={id} />

      {!!approvals.data?.length && (
        <>
          <h3>Approvals</h3>
          <ul className="list">
            {approvals.data.map((a) => (
              <li key={a.id} className="card task">
                <a href={`#/approvals/${a.id}`} className="grow ellipsis">
                  {a.text}
                </a>
                <span className="muted small">
                  {APPROVAL_RU[a.status]}
                  {a.scope === 'task' && ' for this task'}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}

      {!!messages.data?.length && (
        <>
          <h3>Messages</h3>
          <ul className="list">
            {messages.data.map((m) => (
              <li key={m.id} className="small">
                <strong>{name(m.author)}</strong>: <span className="pre">{m.text.slice(0, 600)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

/** План Lead — handoff эпика. */
function EpicPlan({ id }: { id: string }) {
  const { data, reload } = useApi<{ version: number; text: string | null }>(`/tasks/${id}/handoff`);
  useLive((d) => d.type === 'job.updated' && d.data.taskId === id && reload());
  if (!data?.text) return null;
  return (
    <details className="small" open>
      <summary>Lead's plan and summary (v{data.version})</summary>
      <div className="pre">{data.text}</div>
    </details>
  );
}

interface FindingsReport {
  id: string;
  jobId: string;
  summary: string;
  findings: { severity: Severity; title: string; file?: string; line?: number; evidence: string; recommendation: string; taskId?: string }[];
  createdAt: string;
}

/** Находки аудита таблицей с фильтром по серьёзности; находка ведёт к созданной из неё задаче. */
function Findings({ id }: { id: string }) {
  const { data, reload } = useApi<FindingsReport[]>(`/tasks/${id}/findings`);
  const [min, setMin] = useState<Severity>('info');
  useLive((d) => d.type === 'job.updated' && d.data.taskId === id && reload());
  if (!data?.length) return null;
  const shown = (f: { severity: Severity }) => SEVERITIES.indexOf(f.severity) <= SEVERITIES.indexOf(min);
  return (
    <>
      <h3>Findings</h3>
      <label className="small row">
        at least
        <select value={min} onChange={(e) => setMin(e.target.value as Severity)} aria-label="Minimum severity">
          {SEVERITIES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
      </label>
      {data.map((r) => (
        <div key={r.id}>
          <p className="small pre">{r.summary}</p>
          <div className="table-wrap">
            <table className="findings">
              <thead>
                <tr>
                  <th>Severity</th>
                  <th>What</th>
                  <th>Where</th>
                  <th>Fix</th>
                </tr>
              </thead>
              <tbody>
                {r.findings.filter(shown).map((f, i) => (
                  <tr key={i} className={`sev-${f.severity}`}>
                    <td>
                      <span className={`badge sev-${f.severity}`}>{f.severity}</span>
                    </td>
                    <td>
                      {f.taskId ? <a href={`#/task/${f.taskId}`}>{f.title}</a> : f.title}
                      <div className="muted small pre">{f.evidence}</div>
                    </td>
                    <td className="small">{f.file ? <code>{`${f.file}${f.line ? `:${f.line}` : ''}`}</code> : '—'}</td>
                    <td className="small">{f.recommendation}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ))}
    </>
  );
}
