// System → Memory (6.4): что агенты обо мне помнят, откуда и когда использовалось; Edit / Pin / Move / Forget,
// ожидающие моего одобрения, Memory review после консолидации, добавить вручную, экспорт. Поиск — тот же ранг, что у агентов.
import { useState } from 'react';
import type { MemoryItem } from '@kityz/core';
import { api, getToken, useApi, useLive } from './api.ts';
import { HoldButton } from './island/Island.tsx';

export type MemoryView = MemoryItem & { taskTitle: string | null };
interface Review {
  id: string;
  scope: string;
  createdAt: string;
  changes: { kind: string; ids: string[]; text?: string; type?: string; reason?: string; question?: string; status: string }[];
}
export interface MemorySummary {
  scopes: { scope: string; name: string; active: number; pending: number }[];
  notices: MemoryView[];
  pending: MemoryView[];
  reviews: Review[];
  warnings: string[];
}
const TYPES = ['preference', 'decision', 'fact', 'episode'] as const;
const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : '—');

export function MemoryScreen({ scope }: { scope?: string | undefined }) {
  const [tab, setTab] = useState(scope ?? 'all');
  const [q, setQ] = useState('');
  const [type, setType] = useState('');
  const [unused, setUnused] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const summary = useApi<MemorySummary>('/memory/summary');
  const params = new URLSearchParams({
    ...(tab !== 'all' && tab !== 'pending' && { scope: tab }),
    ...(tab === 'pending' && { status: 'pending' }),
    ...(q.trim() && { q: q.trim() }),
    ...(type && { type }),
    ...(unused && { unused: '90' }),
  });
  const list = useApi<MemoryView[]>(`/memory?${params}`);
  useLive((d) => {
    if (d.type === 'memory.updated') (list.reload(), summary.reload());
  });
  const s = summary.data;
  const name = (id: string) => s?.scopes.find((x) => x.scope === id)?.name ?? id;
  const act = (p: Promise<unknown>) => p.then(() => (setErr(null), list.reload(), summary.reload()), (e: Error) => setErr(e.message));
  const pendingCount = s?.pending.length ?? 0;

  return (
    <section className="system memory-screen">
      <header className="screen-head">
        <h1>Memory</h1>
        <div className="row muted small">
          <span className="grow">What the agents remember about you. Notes live in AI/Agents/&lt;agent&gt;/memory.md.</span>
          <Export />
        </div>
      </header>
      {err && <p className="error">{err}</p>}
      {s?.warnings.map((w) => (
        <p key={w} className="error small">
          {w}
        </p>
      ))}
      {s?.reviews.map((r) => (
        <ReviewCard key={r.id} r={r} name={name} onDone={() => (list.reload(), summary.reload())} />
      ))}

      <div className="row tabs-scroll">
        <button className={`chip ${tab === 'all' ? 'active' : ''}`} onClick={() => setTab('all')}>
          All
        </button>
        {s?.scopes
          .filter((x) => x.active || x.scope === 'team')
          .map((x) => (
            <button key={x.scope} className={`chip ${tab === x.scope ? 'active' : ''}`} onClick={() => setTab(x.scope)}>
              {x.name} {x.active}
            </button>
          ))}
        <button className={`chip ${tab === 'pending' ? 'active' : ''}`} onClick={() => setTab('pending')}>
          Pending{pendingCount ? ` ${pendingCount}` : ''}
        </button>
      </div>
      <div className="row">
        <input className="grow" type="search" placeholder="Search like the agents do" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search memory" />
        <select value={type} onChange={(e) => setType(e.target.value)} aria-label="Type">
          <option value="">All types</option>
          {TYPES.map((t) => (
            <option key={t}>{t}</option>
          ))}
        </select>
        <label className="small row">
          <input type="checkbox" checked={unused} onChange={(e) => setUnused(e.target.checked)} /> unused 90 days
        </label>
      </div>

      <ul className="list">
        {list.data?.map((m) => (
          <Row key={m.id} m={m} name={name} scopes={s?.scopes.map((x) => x.scope) ?? []} act={act} />
        ))}
        {list.data?.length === 0 && <li className="muted small">{q ? 'Nothing found.' : 'Nothing remembered here yet.'}</li>}
      </ul>

      <Add scopes={s?.scopes ?? []} defaultScope={tab !== 'all' && tab !== 'pending' ? tab : 'team'} act={act} />
      {tab !== 'all' && tab !== 'pending' && (list.data?.length ?? 0) > 0 && (
        <div className="row">
          <HoldButton label={`Hold to forget everything of ${name(tab)}`} ariaLabel={`Forget all memory of ${name(tab)}`} disabled={false} onDone={() => void act(api('/memory/forget-all', { method: 'POST', body: { scope: tab } }))} />
        </div>
      )}
    </section>
  );
}

function Row({ m, name, scopes, act }: { m: MemoryView; name: (s: string) => string; scopes: string[]; act: (p: Promise<unknown>) => void }) {
  const [edit, setEdit] = useState<string | null>(null);
  const [sure, setSure] = useState(false);
  const patch = (body: object) => act(api(`/memory/${m.id}`, { method: 'PATCH', body }));
  return (
    <li className={`card memory-row ${m.status === 'pending' ? 'pending' : ''}`}>
      {edit === null ? (
        <div className="memory-text">{m.text}</div>
      ) : (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            patch({ text: edit });
            setEdit(null);
          }}
        >
          <textarea value={edit} maxLength={300} onChange={(e) => setEdit(e.target.value)} aria-label="Memory text" />
          <div className="row">
            <button type="submit">Save</button>
            <button type="button" className="secondary" onClick={() => setEdit(null)}>
              Cancel
            </button>
          </div>
        </form>
      )}
      <div className="muted small row wrap">
        <span className="badge">{m.type}</span>
        <span>{name(m.scope)}</span>
        {m.taskTitle && m.sourceTask && (
          <a href={`#/task/${m.sourceTask}`}>from task: {m.taskTitle}</a>
        )}
        {!m.sourceTask && <span>{m.source === 'me' ? 'written by you' : m.source === 'consolidation' ? 'from consolidation' : 'from a chat'}</span>}
        <span>created {day(m.createdAt)}</span>
        <span>used {m.useCount}× · last {day(m.lastUsedAt)}</span>
        {m.pinned && <span className="badge">pinned</span>}
        {m.trust === 'external' && <span className="badge">external</span>}
        {!m.inVault && m.status === 'active' && <span className="badge">not in vault yet</span>}
        {m.status === 'pending' && <span className="badge status-wait">waiting for you</span>}
      </div>
      <div className="row wrap">
        {m.status === 'pending' ? (
          <button onClick={() => act(api(`/memory/${m.id}/allow`, { method: 'POST' }))}>Allow</button>
        ) : (
          <>
            <button className="secondary small" onClick={() => setEdit(m.text)}>
              Edit
            </button>
            <button className="secondary small" onClick={() => patch({ pinned: !m.pinned })}>
              {m.pinned ? 'Unpin' : 'Pin'}
            </button>
            <select className="small" value={m.scope} onChange={(e) => patch({ scope: e.target.value })} aria-label="Move to">
              {scopes.map((s) => (
                <option key={s} value={s}>
                  {s === m.scope ? `in ${name(s)}` : `move to ${name(s)}`}
                </option>
              ))}
            </select>
          </>
        )}
        {sure ? (
          <button className="danger small" onClick={() => act(api(`/memory/${m.id}/forget`, { method: 'POST' }))}>
            Forget forever?
          </button>
        ) : (
          <button className="secondary small" onClick={() => setSure(true)}>
            Forget
          </button>
        )}
      </div>
    </li>
  );
}

function Add({ scopes, defaultScope, act }: { scopes: MemorySummary['scopes']; defaultScope: string; act: (p: Promise<unknown>) => void }) {
  const [text, setText] = useState('');
  const [type, setType] = useState<(typeof TYPES)[number]>('preference');
  const [scope, setScope] = useState(defaultScope);
  return (
    <form
      className="card stack"
      onSubmit={(e) => {
        e.preventDefault();
        if (!text.trim()) return;
        act(api('/memory', { method: 'POST', body: { text, type, scope } }).then(() => setText('')));
      }}
    >
      <strong>Add memory</strong>
      <input value={text} onChange={(e) => setText(e.target.value)} maxLength={300} placeholder="Doesn't drink coffee after 16:00" aria-label="New memory" />
      <div className="row">
        <select value={type} onChange={(e) => setType(e.target.value as (typeof TYPES)[number])} aria-label="Type">
          {TYPES.map((t) => (
            <option key={t}>{t}</option>
          ))}
        </select>
        <select value={scope} onChange={(e) => setScope(e.target.value)} aria-label="For">
          {scopes.map((s) => (
            <option key={s.scope} value={s.scope}>
              {s.name}
            </option>
          ))}
        </select>
        <button type="submit" disabled={!text.trim()}>
          Save
        </button>
      </div>
    </form>
  );
}

/** Экспорт: JSON и Markdown активных записей (без следов забытого). */
function Export() {
  const get = async (format: 'json' | 'md') => {
    const r = await fetch(`/api/memory/export?format=${format}`, { headers: { authorization: `Bearer ${getToken() ?? ''}` } });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(await r.blob());
    a.download = `kityz-memory.${format}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1_000);
  };
  return (
    <span className="row">
      <button className="link small" onClick={() => void get('json')}>
        Export JSON
      </button>
      <button className="link small" onClick={() => void get('md')}>
        Markdown
      </button>
    </span>
  );
}

const KIND: Record<string, string> = { merge: 'Merge', rewrite: 'Rewrite', expire: 'Retire', conflict: 'Conflict', promote: 'Promote to a fact' };
/** Memory review: изменения консолидации, которые без меня не применяются. */
export function ReviewCard({ r, name, onDone }: { r: Review; name: (s: string) => string; onDone: () => void }) {
  const [err, setErr] = useState<string | null>(null);
  const { data: items } = useApi<MemoryView[]>(`/memory?scope=${r.scope}`);
  const text = (id: string) => items?.find((m) => m.id === id)?.text ?? id;
  const send = (decisions: Record<string, string>) => api(`/memory/reviews/${r.id}`, { method: 'POST', body: { decisions } }).then(onDone, (e: Error) => setErr(e.message));
  const open = r.changes.map((c, i) => [c, i] as const).filter(([c]) => c.status === 'pending');
  if (!open.length) return null;
  return (
    <div className="card memory-review">
      <strong>
        Memory review · {name(r.scope)} · {open.length} change{open.length === 1 ? '' : 's'}
      </strong>
      {err && <p className="error small">{err}</p>}
      {open.map(([c, i]) => (
        <div key={i} className="stack small">
          <div>
            <span className="badge">{KIND[c.kind] ?? c.kind}</span> {c.question ?? c.reason ?? ''}
          </div>
          <ul className="muted">
            {c.ids.map((id) => (
              <li key={id}>
                <s>{text(id)}</s>
              </li>
            ))}
          </ul>
          {c.text && <div>→ {c.text}</div>}
          <div className="row wrap">
            {c.kind === 'conflict' ? (
              <>
                {c.ids.map((id) => (
                  <button key={id} className="secondary small" onClick={() => void send({ [i]: `keep:${id}` })}>
                    Keep “{text(id).slice(0, 30)}”
                  </button>
                ))}
                <button className="secondary small" onClick={() => void send({ [i]: 'both' })}>
                  Keep both
                </button>
              </>
            ) : (
              <>
                <button className="small" onClick={() => void send({ [i]: 'accept' })}>
                  Accept
                </button>
                <button className="secondary small" onClick={() => void send({ [i]: 'reject' })}>
                  Reject
                </button>
              </>
            )}
          </div>
        </div>
      ))}
      {open.some(([c]) => c.kind !== 'conflict') && (
        <button onClick={() => void send(Object.fromEntries(open.filter(([c]) => c.kind !== 'conflict').map(([, i]) => [i, 'accept'])))}>Accept all</button>
      )}
    </div>
  );
}
