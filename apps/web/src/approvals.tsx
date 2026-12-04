import { useEffect, useRef, useState } from 'react';
import type { Approval } from '@kityz/core';
import { api, getToken, upsert, useApi, useLive, type AgentView, type Deadline, type Task } from './api.ts';
import { Entity } from './entities/Entity.tsx';
import { AgentMark } from './entities/AgentMark.tsx';
import { agentLabel } from './entities/agents.ts';
import { useTaskActions } from './taskActions.ts';
import { removeDraft, resumeDrafts, type Draft } from './island/store.ts';

const STATUS_RU: Record<Approval['status'], string> = { pending: 'pending', answered: 'answered', approved: 'approved', denied: 'denied', expired: 'expired', cancelled: 'cancelled' };
const KIND_RU: Record<Approval['kind'], string> = { question: 'question', approval: 'request', permission: 'permission', plan: 'plan' };

/** Задачи агентов, готовые к моему ревью: принять или вернуть (Inbox, Home, счётчик вкладки). */
export const inReview = (list: Task[] | null) => (list ?? []).filter((t) => t.status === 'review' && t.assignee !== 'me' && !t.id.startsWith('chat-'));

/** Сколько вопросов, запросов и ревью ждут меня — для счётчика на вкладке. */
export function usePendingCount(): number {
  const { data, setData } = useApi<Approval[]>('/approvals?status=pending');
  const { data: dl, setData: setDl } = useApi<Deadline[]>('/deadlines?status=pending');
  const { data: money, reload: reloadMoney } = useApi<{ importId: string | null }[]>('/money/entries?status=draft');
  const { data: tasks, setData: setTasks } = useApi<Task[]>('/tasks?status=review');
  useLive((d) => {
    if (d.type === 'money.updated') reloadMoney();
    if (d.type === 'task.updated') setTasks((list) => upsert(list, d.data));
    if (d.type === 'deadline.updated') setDl((list) => [...(list ?? []).filter((x) => x.id !== d.data.id), ...(d.data.status === 'pending' ? [d.data] : [])]);
    if (d.type !== 'approval.updated') return;
    setData((list) => {
      const rest = (list ?? []).filter((a) => a.id !== d.data.id);
      return d.data.status === 'pending' ? [...rest, d.data] : rest;
    });
  });
  return (data?.length ?? 0) + (dl?.length ?? 0) + moneyCards(money) + inReview(tasks).length;
}

/** Черновики Acc: каждая трата — карточка, импорт выписки — одна. */
const moneyCards = (list: { importId: string | null }[] | null) => (list ? list.filter((e) => !e.importId).length + new Set(list.filter((e) => e.importId).map((e) => e.importId)).size : 0);
const de = (d: string) => d.split('-').reverse().join('.');
const FLAG: Record<string, string> = { mismatch: "Check: Legal's date differs", past: 'This deadline may have already passed', low: 'Check with a professional' };

/** Срок от Legal (5.6): безопасная дата крупно, цитата, расчёт; Accept / своя дата / Reject. Решение — для того, что на экране (hash). */
function DeadlineCard({ p, onDone }: { p: Deadline; onDone: (p: Deadline) => void }) {
  const [mode, setMode] = useState<'date' | 'reject' | null>(null);
  const [date, setDate] = useState(p.safeDate);
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const decide = (body: object) =>
    api<Deadline & { noteError?: string | null }>(`/deadlines/${p.id}/decide`, { method: 'POST', body: { ...body, expectHash: p.hash } }).then(
      (r) => (r.noteError && setError(`Saved, but the note was not updated: ${r.noteError}`), onDone(r)),
      (e: Error) => setError(e.message),
    );
  return (
    <div className="card approval deadline">
      <div className="row">
        <Entity agent="legal" size={36} />
        <strong>Legal</strong>
        <span className="badge">deadline</span>
        <span className="badge">{p.kind.replace('_', ' ')}</span>
      </div>
      <div className="question">{p.title}</div>
      <div className="deadline-date">
        {de(p.safeDate)}
        {p.calcDate !== p.safeDate && <span className="muted small"> · calculated {de(p.calcDate)}</span>}
      </div>
      {p.flags.map((f) => (
        <div key={f} className="error small">
          {FLAG[f] ?? f}
        </div>
      ))}
      <blockquote className="small">
        “{p.quote}” <span className="muted">p. {p.page ?? '?'}</span>
      </blockquote>
      <details className="small">
        <summary>How it was calculated</summary>
        <div className="muted">
          {p.anchor.what}: {de(p.anchor.date)}
        </div>
        {p.explanation.map((x, i) => (
          <div key={i}>{x}</div>
        ))}
        {p.note && <div className="muted">{p.note}</div>}
      </details>
      {p.notePath && (
        <a className="small" href={`#/notes/${encodeURIComponent(p.notePath)}`}>
          note →
        </a>
      )}
      {mode === 'date' && <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />}
      {mode && <textarea rows={2} placeholder={mode === 'date' ? 'Why this date? (goes to the note)' : 'Why not? (Legal reads it)'} value={text} onChange={(e) => setText(e.target.value)} />}
      <div className="row">
        {mode === null ? (
          <>
            <button onClick={() => void decide({ decision: 'accept' })}>Accept</button>
            <button className="secondary" onClick={() => setMode('date')}>
              Accept with date…
            </button>
            <button className="danger" onClick={() => setMode('reject')}>
              Reject
            </button>
          </>
        ) : (
          <>
            <button disabled={!text.trim() || (mode === 'date' && !date)} className={mode === 'reject' ? 'danger' : ''} onClick={() => void decide(mode === 'date' ? { decision: 'accept', date, reason: text.trim() } : { decision: 'reject', comment: text.trim() })}>
              {mode === 'date' ? `Accept for ${de(date)}` : 'Reject'}
            </button>
            <button className="secondary" onClick={() => (setMode(null), setText(''))}>
              Back
            </button>
          </>
        )}
      </div>
      {error && <p className="error small">{error}</p>}
    </div>
  );
}

interface MemoryCardItem {
  id: string;
  scope: string;
  text: string;
  type: string;
}
/** Память (6.4): новые предпочтения и решения (лёгкая карточка), ожидающие моего разрешения, Memory review. */
function MemoryInbox({ name }: { name: (id: string) => string }) {
  const { data, reload } = useApi<{ notices: MemoryCardItem[]; pending: MemoryCardItem[]; reviews: { id: string; changes: { status: string }[] }[] }>('/memory/summary');
  useLive((d) => d.type === 'memory.updated' && reload());
  const act = (path: string) => void api(path, { method: 'POST' }).then(reload, reload);
  const who = (scope: string) => (scope === 'team' ? 'Team memory' : `${name(scope)} remembered`);
  const review = (data?.reviews ?? []).reduce((n, r) => n + r.changes.filter((c) => c.status === 'pending').length, 0);
  return (
    <>
      {review > 0 && (
        <a className="card draft-group" href="#/system/memory">
          <strong className="grow">
            Memory review: {review} change{review === 1 ? '' : 's'} to look at
          </strong>
          <span>→</span>
        </a>
      )}
      {data?.pending.map((m) => (
        <div key={m.id} className="card memory-card">
          <div className="small muted">{m.scope === 'team' ? 'For the whole team — needs you' : `${name(m.scope)} wants to remember (from an outside source)`}</div>
          <div>{m.text}</div>
          <div className="row">
            <button onClick={() => act(`/memory/${m.id}/allow`)}>Allow</button>
            <button className="secondary" onClick={() => act(`/memory/${m.id}/forget`)}>
              Forget
            </button>
          </div>
        </div>
      ))}
      {data?.notices.map((m) => (
        <div key={m.id} className="card memory-card">
          <div className="small muted">
            {who(m.scope)} · {m.type}
          </div>
          <div>{m.text}</div>
          <div className="row">
            <button className="secondary" onClick={() => act(`/memory/${m.id}/seen`)}>
              OK
            </button>
            <a className="button secondary" href={`#/system/memory/${m.scope}`} onClick={() => act(`/memory/${m.id}/seen`)}>
              Edit
            </a>
            <button className="secondary" onClick={() => act(`/memory/${m.id}/forget`)}>
              Forget
            </button>
          </div>
        </div>
      ))}
    </>
  );
}

export function Approvals({ focus }: { focus?: string | undefined }) {
  const { data, setData } = useApi<Approval[]>('/approvals');
  const { data: agents } = useApi<AgentView[]>('/agents');
  const { data: drafts, setData: setDrafts, reload: reloadDrafts } = useApi<Draft[]>('/attachments?status=draft');
  const { data: deadlines, setData: setDeadlines } = useApi<Deadline[]>('/deadlines?status=pending');
  const dropDeadline = (p: Deadline) => setDeadlines((list) => list && list.filter((x) => x.id !== p.id));
  const { data: money, reload: reloadMoney } = useApi<{ importId: string | null }[]>('/money/entries?status=draft');
  const bob = moneyCards(money);
  const { data: tasks, setData: setTasks } = useApi<Task[]>('/tasks?status=review');
  const [error, setError] = useState<string | null>(null);
  const actions = useTaskActions(setError);
  useLive((d) => {
    if (d.type === 'money.updated') reloadMoney();
    if (d.type === 'task.updated') setTasks((list) => upsert(list, d.data));
    if (d.type === 'deadline.updated') d.data.status === 'pending' ? setDeadlines((list) => upsert(list, d.data)) : dropDeadline(d.data);
    if (d.type === 'approval.updated') setData((list) => upsert(list, d.data));
    // новый черновик — перечитать (в дельте не вся запись); отправленный или удалённый — убрать
    if (d.type === 'attachment.updated') d.data.status === 'draft' ? reloadDrafts() : setDrafts((list) => list && list.filter((f) => f.id !== d.data.id));
  });
  const name = (id: string) => agents?.find((a) => a.id === id)?.name ?? id;

  const pending = (data ?? []).filter((a) => a.status === 'pending').sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const done = (data ?? []).filter((a) => a.status !== 'pending').slice(0, 8);
  const review = inReview(tasks);
  const waiting = pending.length + (deadlines?.length ?? 0) + review.length + bob;
  const empty = data && !waiting && !drafts?.length;
  return (
    <section className="inbox">
      <header className="screen-head">
        <h1>Inbox</h1>
        <div className="muted small">{waiting ? `${waiting} waiting for you` : 'Nobody is waiting for you'}</div>
      </header>
      {error && <p className="error small">{error}</p>}
      <div className="inbox-grid">
        <div className="inbox-main">
          {bob > 0 && (
            <a className="card draft-group" href="#/money">
              <Entity agent="acc" size={36} />
              <strong className="grow">
                Acc: {bob} spending {bob === 1 ? 'card' : 'cards'} to review
              </strong>
              <span>→</span>
            </a>
          )}
          {deadlines?.map((p) => (
            <DeadlineCard key={p.id} p={p} onDone={dropDeadline} />
          ))}
          <MemoryInbox name={name} />
          {pending.map((a) => (
            <Pending key={a.id} a={a} agent={name(a.agent)} focused={a.id === focus} />
          ))}
          {review.map((t) => (
            <div key={t.id} className="card inbox-review">
              <AgentMark agent={t.assignee} size={32} />
              <a className="grow inbox-review-text" href={`#/task/${t.id}`}>
                <strong className="ellipsis">{t.title}</strong>
                <span className="muted small">{agentLabel(t.assignee)} · ready for review</span>
              </a>
              <span className="row nowrap">
                <button className="small primary" onClick={() => void actions.accept(t)}>
                  Accept
                </button>
                <button className="small secondary" onClick={() => actions.giveBack(t)}>
                  Send back
                </button>
              </span>
            </div>
          ))}
          <DraftGroups drafts={drafts ?? []} name={name} onDelete={(ids) => setDrafts((list) => list && list.filter((f) => !ids.includes(f.id)))} />
          {empty && (
            <div className="panel inbox-empty">
              <Entity agent="dev" state="idle" size={56} />
              <div>
                <strong>Nobody is waiting for you.</strong>
                <p className="muted small">Questions, permissions, plans, reviews and deadlines from the crew land here.</p>
              </div>
            </div>
          )}
        </div>
        <aside className="panel inbox-recent">
          <header className="panel-head">
            <h2>Recent decisions</h2>
          </header>
          {done.length ? (
            <ul className="home-list">
              {done.map((a) => (
                <li key={a.id} className="home-row">
                  <AgentMark agent={a.agent} size={24} />
                  <span className="home-text">
                    <span className="ellipsis">{a.text}</span>
                    <span className="muted small ellipsis">
                      {name(a.agent)} · {STATUS_RU[a.status]}
                      {a.answer && ` · ${a.answer}`}
                    </span>
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted small">Your answers to the crew show up here.</p>
          )}
        </aside>
      </div>
    </section>
  );
}

/** Дерево плана эпика: предложенные задачи с исполнителями и зависимостями; галочка снята — задача не запустится. */
function PlanTree({ epicId, off, toggle }: { epicId: string; off: Set<string>; toggle: (id: string) => void }) {
  const { data: tasks } = useApi<Task[]>(`/tasks?parentId=${epicId}`);
  const { data: agents } = useApi<AgentView[]>('/agents');
  const name = (id: string) => agents?.find((x) => x.id === id)?.name ?? id;
  const plan = (tasks ?? []).filter((t) => t.status === 'proposed').reverse();
  const title = (id: string) => tasks?.find((t) => t.id === id)?.title ?? id;
  if (!tasks) return <p className="muted small">…</p>;
  return (
    <ul className="plan">
      {plan.map((t) => (
        <li key={t.id}>
          <label className="row">
            <input type="checkbox" checked={!off.has(t.id)} onChange={() => toggle(t.id)} />
            <span className="grow">
              <strong>{name(t.assignee)}</strong> · {t.title}
              {t.dependsOn.length > 0 && <span className="muted small"> · after: {t.dependsOn.map(title).join(', ')}</span>}
            </span>
          </label>
        </li>
      ))}
    </ul>
  );
}

/** Скриншот робот-браузера (6.2): только токеном приложения, через blob — <img> заголовок не поставит. */
export function Shot({ id, alt }: { id: string; alt: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let u: string | null = null;
    let live = true;
    fetch(`/api/browser/shots/${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${getToken() ?? ''}` } })
      .then((r) => (r.ok ? r.blob() : null))
      .then((b) => b && live && setUrl((u = URL.createObjectURL(b))))
      .catch(() => {});
    return () => {
      live = false;
      if (u) URL.revokeObjectURL(u);
    };
  }, [id]);
  return url ? <img className="shot" src={url} alt={alt} /> : null;
}

export function Pending({ a, agent, focused }: { a: Approval; agent: string; focused: boolean }) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const [off, setOff] = useState<Set<string>>(new Set());
  const toggle = (id: string) => setOff((s) => (s.has(id) ? new Set([...s].filter((x) => x !== id)) : new Set([...s, id])));
  useEffect(() => {
    if (focused) ref.current?.scrollIntoView({ block: 'center' });
  }, [focused]);

  // решение привязано к тому, что на экране (detailsHash): подменили details — сервер ответит 409
  const send = (body: { answer?: string; decision?: 'approve' | 'deny'; scope?: 'once' | 'task'; exclude?: string[] }) =>
    api(`/approvals/${a.id}/answer`, { method: 'POST', body: { ...body, expectHash: a.detailsHash } }).catch((e: Error) => setError(e.message));
  const waited = Math.max(0, Math.round((Date.now() - Date.parse(a.createdAt)) / 60_000));
  const comment = text.trim() ? { answer: text.trim() } : {};
  const input = a.kind === 'permission' && a.details ? (JSON.parse(a.details) as { input?: { command?: string; file_path?: string } }).input : undefined;
  // у сессии нет персоны агента: без зверька и со своей подписью; кнопки «на задачу» нет, у её одобрений пустой taskId
  const session = a.agent === 'session';

  return (
    <div ref={ref} className={`card approval ${focused ? 'focused' : ''}`}>
      <div className="row">
        {!session && <Entity agent={a.agent} size={36} />}
        <strong>{agent}</strong>
        <span className="badge">{KIND_RU[a.kind]}</span>
        {a.category && <span className="badge">{a.category}</span>}
        <span className="muted small">waiting {waited} min{a.parkedAt ? (session ? ' · the run paused; your answer resumes it' : ' · the agent stopped; your answer resumes the task') : ''}</span>
      </div>
      <div className="question">{a.text}</div>
      {input?.command && <pre className="stat">{input.command}</pre>}
      {a.reason && <div className="small">Why: {a.reason}</div>}
      {a.kind === 'plan' && a.taskId && <PlanTree epicId={a.taskId} off={off} toggle={toggle} />}
      {a.details && a.kind !== 'permission' && (a.kind === 'plan' ? (
        <details className="small">
          <summary>Lead's plan</summary>
          <div className="pre">{a.details}</div>
        </details>
      ) : a.category === 'vault_write' ? (
        // diff правки vault — только текстом, моноширинно (5.1)
        <pre className="stat diff">{a.details}</pre>
      ) : (
        <div className="muted small pre">{a.details.replace(/\nScreenshot: [\w-]+$/, '')}</div>
      ))}
      {a.category === 'browser_commit' && /Screenshot: ([\w-]+)/.exec(a.details ?? '') && <Shot id={/Screenshot: ([\w-]+)/.exec(a.details!)![1]!} alt="The page right before the action; the element is outlined" />}
      {a.category === 'browser_owner' && (
        <a className="small" href="#/system/robot">
          Open the robot browser →
        </a>
      )}
      {a.taskId && (
        <a className="small" href={`#/task/${a.taskId}`}>
          task →
        </a>
      )}
      {a.execute === 'push_branch' && <div className="small">After Allow, the system pushes this run's kityz/… branch to origin (no force).</div>}
      {a.options && (
        <div className="row">
          {a.options.map((o) => (
            <button key={o} className="chip" onClick={() => void send({ answer: o })}>
              {o}
            </button>
          ))}
        </div>
      )}
      <textarea rows={2} placeholder={a.kind === 'question' ? 'Your answer' : 'Comment (optional)'} value={text} onChange={(e) => setText(e.target.value)} />
      <div className="row">
        {a.kind === 'question' ? (
          <button disabled={!text.trim()} onClick={() => void send({ answer: text.trim() })}>
            Answer
          </button>
        ) : a.kind === 'plan' ? (
          <>
            <button onClick={() => void send({ decision: 'approve', exclude: [...off], ...comment })}>Start plan</button>
            <button className="danger" disabled={!text.trim()} title="Lead reworks the plan with your comment" onClick={() => void send({ decision: 'deny', answer: text.trim() })}>
              Reject with comment
            </button>
          </>
        ) : a.kind === 'permission' ? (
          <>
            <button onClick={() => void send({ decision: 'approve', scope: 'once', ...comment })}>Allow once</button>
            {a.taskId && (
              <button className="secondary" onClick={() => void send({ decision: 'approve', scope: 'task', ...comment })} title={`Everything in “${a.category}” until the task ends`}>
                For this task
              </button>
            )}
            <button className="danger" onClick={() => void send({ decision: 'deny', ...comment })}>
              Deny
            </button>
          </>
        ) : (
          <>
            <button onClick={() => void send({ decision: 'approve', ...comment })}>Allow</button>
            <button className="danger" onClick={() => void send({ decision: 'deny', ...comment })}>
              Deny
            </button>
          </>
        )}
      </div>
      {error && <p className="error small">{error}</p>}
    </div>
  );
}

/** Файлы, брошенные коту без Send (4.6): ждут указаний 7 дней. Continue — обратно в composer острова. */
function DraftGroups({ drafts, name, onDelete }: { drafts: Draft[]; name: (id: string) => string; onDelete: (ids: string[]) => void }) {
  const byAgent = new Map<string, Draft[]>();
  for (const f of drafts) byAgent.set(f.agentId, [...(byAgent.get(f.agentId) ?? []), f]);
  return [...byAgent].map(([agent, files]) => (
    <div key={agent} className="card draft-group">
      <Entity agent={agent} size={64} />
      <div className="grow">
        <strong>
          {files.length === 1 ? '1 file' : `${files.length} files`} for {name(agent)} waiting for instructions
        </strong>
        <div className="muted small ellipsis">{files.map((f) => f.name).join(', ')}</div>
        <div className="row">
          <button className="small" onClick={() => resumeDrafts(agent, files)}>
            Continue
          </button>
          <button
            className="small secondary"
            onClick={() => {
              files.forEach((f) => removeDraft(f.id));
              onDelete(files.map((f) => f.id));
            }}
          >
            Delete
          </button>
        </div>
      </div>
    </div>
  ));
}
