// Остров (шаг 4.6): пилюля сверху — что делают коты, кто ждёт меня, approve/deny, быстрый чат, бросок файла и composer.
// Постоянная пилюля — только в десктоп-острове (раскрытие наведением на край экрана решает Rust); в вебе — лишь загрузка, notice, drop и composer.
// Состояние — model.ts (чистая islandView) + store.ts; морфинг размеров — FLIP через WAAPI (View Transitions на iPhone выключены).
import { useEffect, useLayoutEffect, useRef, useState, type DragEvent, type KeyboardEvent } from 'react';
import { ACCEPT, type Approval } from '@kityz/core';
import { api, upsert, useApi, useConnected, useLive, type AgentView, type Message } from '../api.ts';
import { Entity } from '../entities/Entity.tsx';
import { feed } from '../cats/catStore.ts';
import { usePrefs } from '../cats/sound.tsx';
import { islandView, type IslandAgent, type Mode } from './model.ts';
import { awaitingDelivery, closeComposer, closeIsland, giveFiles, island, notify, openIsland, removeDraft, sendComposer, setDragging, useIsland, type Composer } from './store.ts';

const reduced = typeof window !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const fine = typeof window !== 'undefined' && matchMedia('(pointer: fine) and (hover: hover)').matches;
const COMPACT = new Set<Mode>(['active', 'attention', 'transfer', 'notice', 'offline']);
/** Что веб показывает без постоянной пилюли. */
const TRANSIENT = new Set<Mode>(['transfer', 'notice', 'drop']);
/** Сколько места остров занимает над контентом: тонкая бровь или компактная пилюля; open / drop — поверх. */
const RESERVE: Partial<Record<Mode, number>> = { rest: 16, active: 52, attention: 52, transfer: 52, notice: 52, offline: 44 };
/** Кнопки решения неактивны после появления карточки или смены её содержимого — защита от промаха. */
export const ARM_MS = 500;
export const HOLD_MS = 800;
const waited = (iso: string, now: number) => {
  const m = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  return m < 1 ? 'just now' : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
};
const kb = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

export function Island({ ambient = true }: { ambient?: boolean }) {
  useIsland();
  const prefs = usePrefs();
  const s = island();
  const { data: agentList, setData: setAgents } = useApi<AgentView[]>('/agents');
  const { data: pending, setData: setPending, reload: reloadPending } = useApi<Approval[]>('/approvals?status=pending');
  const connected = useConnected();
  const [offlineSince, setOfflineSince] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());
  const [announce, setAnnounce] = useState('');
  const pill = useRef<HTMLDivElement>(null);
  const last = useRef<{ w: number; h: number } | null>(null);
  const touchY = useRef<number | null>(null);
  const seen = useRef(new Set<string>());

  useLive((d) => {
    if (d.type === 'agent.updated') setAgents((l) => l && l.map((a) => (a.id === d.data.id ? d.data : a)));
    if (d.type === 'job.event') setAgents((l) => l && l.map((a) => (a.jobId === d.data.jobId ? { ...a, lastEvent: { seq: d.data.seq, at: d.data.at, event: d.data.event } } : a)));
    if (d.type === 'approval.updated') setPending((l) => (d.data.status === 'pending' ? upsert(l, d.data) : (l ?? []).filter((a) => a.id !== d.data.id)));
    if (d.type === 'attachment.updated' && d.data.status === 'delivered' && awaitingDelivery.has(d.data.id)) {
      notify(`Delivered to ${awaitingDelivery.get(d.data.id)}`);
      awaitingDelivery.delete(d.data.id);
    }
  });
  useEffect(() => setOfflineSince((v) => (connected ? null : (v ?? Date.now()))), [connected]);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(t);
  }, []);
  // последнее одобрение решено из открытой пилюли — свернуться (вид «обзор» после решения не нужен)
  const hadPending = useRef(0);
  useEffect(() => {
    const n = pending?.length ?? 0;
    if (hadPending.current > 0 && n === 0 && island().open && !island().composer) closeIsland();
    hadPending.current = n;
  }, [pending]);
  // aria-live — только о новом одобрении, не о каждом шаге агента
  useEffect(() => {
    const fresh = (pending ?? []).find((a) => !seen.current.has(a.id));
    for (const a of pending ?? []) seen.current.add(a.id);
    if (fresh) setAnnounce(`${agentList?.find((x) => x.id === fresh.agent)?.name ?? fresh.agent} wants: ${fresh.text}`);
  }, [pending, agentList]);

  // файл над окном → режим drop: все коты — цели
  useEffect(() => {
    let depth = 0;
    const files = (e: globalThis.DragEvent) => !!e.dataTransfer?.types.includes('Files');
    const enter = (e: globalThis.DragEvent) => files(e) && (depth++, setDragging(true));
    const leave = (e: globalThis.DragEvent) => files(e) && --depth <= 0 && ((depth = 0), setDragging(false));
    const over = (e: globalThis.DragEvent) => files(e) && e.preventDefault();
    const drop = (e: globalThis.DragEvent) => (files(e) && e.preventDefault(), (depth = 0), setDragging(false)); // мимо цели — браузер не открывает файл
    addEventListener('dragenter', enter);
    addEventListener('dragleave', leave);
    addEventListener('dragover', over);
    addEventListener('drop', drop);
    return () => {
      removeEventListener('dragenter', enter);
      removeEventListener('dragleave', leave);
      removeEventListener('dragover', over);
      removeEventListener('drop', drop);
    };
  }, []);

  const agents: IslandAgent[] = (agentList ?? []).map((a) => ({ id: a.id, name: a.name, running: a.state === 'working' && a.jobStatus === 'running', lastEvent: a.lastEvent ? { at: a.lastEvent.at, event: a.lastEvent.event } : null }));
  const view = islandView({ agents, pending: pending ?? [], transfers: s.transfers, notice: s.notice, offlineSince, open: s.open, dragging: s.dragging, showSteps: prefs.islandSteps }, now);
  const name = (id: string) => agents.find((a) => a.id === id)?.name ?? id;

  // место под остров: контент сдвинут на бровь / компактную пилюлю, open и drop лежат поверх
  const reserve = !ambient ? 0 : (RESERVE[view.mode] ?? null);
  useLayoutEffect(() => {
    if (reserve !== null) document.documentElement.style.setProperty('--island-h', `${reserve}px`);
  }, [reserve]);

  // FLIP: размер пилюли меняется плавно, без прыжка
  useLayoutEffect(() => {
    const el = pill.current;
    if (!el) return;
    const r = { w: el.offsetWidth, h: el.offsetHeight };
    const p = last.current;
    last.current = r;
    if (!p || reduced || (p.w === r.w && p.h === r.h)) return;
    el.animate([{ width: `${p.w}px`, height: `${p.h}px` }, { width: `${r.w}px`, height: `${r.h}px` }], { duration: 220, easing: 'cubic-bezier(0.22, 0.8, 0.24, 1)' });
  });

  useEffect(() => {
    if (!s.open) return;
    const esc = (e: globalThis.KeyboardEvent) => e.key === 'Escape' && close();
    addEventListener('keydown', esc);
    return () => removeEventListener('keydown', esc);
  }, [s.open]);

  if (!ambient && !TRANSIENT.has(view.mode) && !(view.mode === 'open' && s.composer)) return null;

  const close = () => (s.composer ? closeComposer() : closeIsland());
  const expanded = view.mode === 'open' || view.mode === 'drop';
  const onKey = (e: KeyboardEvent) => {
    if (!expanded && (e.key === 'Enter' || e.key === ' ') && e.target === pill.current) return e.preventDefault(), openIsland('click');
    if (expanded && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      const items = [...pill.current!.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], textarea, input, select')];
      const i = items.indexOf(document.activeElement as HTMLElement);
      items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
      e.preventDefault();
    }
  };

  return (
    <>
      {expanded && <div className="island-scrim" onClick={close} aria-hidden="true" />}
      <div
        ref={pill}
        className={`island mode-${view.mode}`}
        role="region"
        aria-label="Crew island"
        tabIndex={0}
        onKeyDown={onKey}
        onClick={() => !expanded && openIsland('click')}
        onTouchStart={(e) => (touchY.current = e.touches[0]?.clientY ?? null)}
        onTouchEnd={(e) => {
          const y0 = touchY.current;
          const y = e.changedTouches[0]?.clientY;
          if (expanded && y0 !== null && y !== undefined && y0 - y > 40) close(); // свайп вверх — закрыть
        }}
      >
        <div className="island-body" key={view.mode}>
          {view.mode === 'rest' && <span className="brow" />}
          {view.mode === 'active' && view.primary && (
            <>
              <Entity agent={view.primary.agent!} size={36} />
              <span className="island-text">{view.primary.text}</span>
              {view.items.length > 1 && <span className="badge">+{view.items.length - 1}</span>}
            </>
          )}
          {view.mode === 'attention' && view.primary && (
            <>
              <Entity agent={view.primary.agent!} size={36} />
              <span className="island-text">{view.primary.text}</span>
              <span className="muted small nowrap">{waited([...(pending ?? [])].sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0]!.createdAt, now)}</span>
              {view.counters.pending > 1 && <span className="badge">1/{view.counters.pending}</span>}
            </>
          )}
          {view.mode === 'transfer' && <TransferRow />}
          {view.mode === 'notice' && view.primary && (
            <>
              <span className={`notice-dot tone-${s.notice?.tone}`} aria-hidden="true" />
              <span className="island-text">{view.primary.text}</span>
            </>
          )}
          {view.mode === 'offline' && (
            <>
              <Entity agent="dev" size={36} dim />
              <span className="island-text muted">Offline · reconnecting</span>
            </>
          )}
          {view.mode === 'drop' && <DropTargets agents={agents} />}
          {view.mode === 'open' &&
            (s.composer ? (
              <ComposerView c={s.composer} agent={agentList?.find((a) => a.id === s.composer!.agent) ?? null} />
            ) : (
              <>
                {!!pending?.length && <ApprovalDeck pending={pending} name={name} now={now} onChanged={reloadPending} />}
                <QuickChat agents={agents} now={now} steps={prefs.islandSteps} />
              </>
            ))}
        </div>
      </div>
      <div className="sr-only" aria-live="polite">
        {announce}
      </div>
    </>
  );
}

function TransferRow() {
  const t = island().transfers.find((x) => x.stage !== 'ready' && x.stage !== 'error');
  if (!t) return null;
  const label = t.stage === 'uploading' ? `Uploading ${Math.round(t.progress * 100)}%` : t.stage === 'checking' ? 'Checking' : 'Ready';
  return (
    <>
      <Entity agent={t.agent} size={36} />
      <span className="island-text">{t.name}</span>
      <span className="progress" role="progressbar" aria-valuenow={Math.round(t.progress * 100)} aria-valuemin={0} aria-valuemax={100} aria-label={label}>
        <i style={{ transform: `scaleX(${t.progress})` }} />
      </span>
      <span className="muted small nowrap">{label}</span>
    </>
  );
}

/** Режим drop: все коты в ряд; кот под курсором насторожился (ready), бросок — ловит. */
function DropTargets({ agents }: { agents: IslandAgent[] }) {
  const folderIn = (e: DragEvent) => [...e.dataTransfer.items].some((i) => i.webkitGetAsEntry?.()?.isDirectory);
  return (
    <div className="drop-row">
      <span className="muted small drop-hint">Drop on a cat</span>
      <div className="drop-cats">
        {agents.map((a) => (
          <div
            key={a.id}
            className="drop-cat"
            onDragEnter={() => feed(a.id, { t: 'dragOver', on: true })}
            onDragOver={(e) => e.preventDefault()}
            onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && feed(a.id, { t: 'dragOver', on: false })}
            onDrop={(e) => {
              e.preventDefault();
              e.stopPropagation();
              void giveFiles(a.id, [...e.dataTransfer.files], 1, folderIn(e));
            }}
          >
            <Entity agent={a.id} size={64} />
            <span className="small">{a.name}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

const QUICK_KEY = 'kityz.quick';
const TODO = 'todo';
const LOG = 6;

/** Быстрый чат: кот (обычный чат, ответ придёт сюда же) или Todo себе одной строкой; Enter — отправить, Shift+Enter — перенос. */
function QuickChat({ agents, now, steps }: { agents: IslandAgent[]; now: number; steps: boolean }) {
  const [target, setTarget] = useState(() => {
    try {
      return localStorage.getItem(QUICK_KEY) ?? '';
    } catch {
      return '';
    }
  });
  const to = target === TODO || agents.some((a) => a.id === target) ? target : (agents[0]?.id ?? TODO);
  const agent = agents.find((a) => a.id === to);
  const { data: log, setData: setLog } = useApi<Message[]>(agent ? `/agents/${agent.id}/messages?limit=${LOG}` : null);
  useLive((d) => d.type === 'message.created' && d.data.thread === agent?.id && setLog((m) => (m && !m.some((x) => x.id === d.data.id) ? [...m, d.data].slice(-LOG) : m)));
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState<string | null>(null);
  const logRef = useRef<HTMLUListElement>(null);
  useLayoutEffect(() => {
    // без return: в новом Chromium scrollTo возвращает Promise, React принял бы его за функцию очистки
    logRef.current?.scrollTo(0, logRef.current.scrollHeight);
  }, [log, agent?.running]);

  const pick = (id: string) => {
    setTarget(id);
    setError(null);
    try {
      localStorage.setItem(QUICK_KEY, id);
    } catch {}
  };
  const send = async () => {
    const t = text.trim();
    if (!t || busy) return;
    setBusy(true);
    setError(null);
    try {
      if (agent) await api(`/agents/${agent.id}/messages`, { method: 'POST', body: { text: t } });
      else setAdded((await api<{ todo?: { title: string } }>('/todos/quick', { method: 'POST', body: { text: t } })).todo?.title ?? 'Reminder set');
      setText('');
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  };

  return (
    <div className="island-open quick">
      <div className="quick-to" role="radiogroup" aria-label="Talk to">
        {agents.map((a) => (
          <button key={a.id} role="radio" aria-checked={to === a.id} className={to === a.id ? 'on' : ''} onClick={() => pick(a.id)}>
            <Entity agent={a.id} size={36} />
            <span className="small">{a.name}</span>
            {a.running && <i className="dot ok pulse" aria-label="working" />}
          </button>
        ))}
        <button role="radio" aria-checked={to === TODO} className={to === TODO ? 'on' : ''} onClick={() => pick(TODO)}>
          <span className="quick-todo" aria-hidden="true">
            <span className="ring" />
          </span>
          <span className="small">Todo</span>
        </button>
      </div>
      {!agents.length && <p className="muted small">No connection. Check Settings in the tray menu.</p>}
      {agent ? (
        <ul className="quick-log" ref={logRef}>
          {log?.map((m) => (
            <li key={m.id} className={`msg from-${m.author === 'me' ? 'me' : m.author === 'system' ? 'system' : 'agent'}`}>
              {m.text}
            </li>
          ))}
          {log?.length === 0 && <li className="muted small">Say hi to {agent.name}.</li>}
          {agent.running && (
            <li className="muted small">
              {agent.name} · {steps && agent.lastEvent ? `${agent.lastEvent.event.type} · ${waited(agent.lastEvent.at, now)} ago` : 'working'}
            </li>
          )}
        </ul>
      ) : (
        <p className="muted small">{added ? `Added · ${added}` : 'One line, like “Call Techniker tomorrow 10:00 !high #admin”'}</p>
      )}
      <form className="quick-input" onSubmit={(e) => (e.preventDefault(), void send())}>
        <textarea
          rows={1}
          value={text}
          placeholder={agent ? `Message ${agent.name}` : 'Add a todo'}
          aria-label={agent ? `Message ${agent.name}` : 'Add a todo'}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && !e.shiftKey && (e.preventDefault(), void send())}
        />
        <button type="submit" disabled={busy || !text.trim()} aria-label="Send">
          ↑
        </button>
      </form>
      {error && <p className="error small">{error}</p>}
      <div className="row small quick-links">
        {agent && (
          <a className="link" href={`#/chat/${agent.id}`} onClick={() => closeIsland()}>
            Open chat
          </a>
        )}
        <a className="link" href={agent ? '#/approvals' : '#/reminders'} onClick={() => closeIsland()}>
          {agent ? 'Inbox' : 'Today'}
        </a>
      </div>
    </div>
  );
}

/** Одобрения по одному, старшее первым; ← → — соседние. */
function ApprovalDeck({ pending, name, now, onChanged }: { pending: Approval[]; name: (id: string) => string; now: number; onChanged: () => void }) {
  const list = [...pending].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const [i, setI] = useState(0);
  const at = Math.min(i, list.length - 1);
  const a = list[at]!;
  const go = (d: number) => setI((at + d + list.length) % list.length);
  return (
    <div
      className="island-open"
      onKeyDown={(e) => {
        if (list.length > 1 && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !(e.target as HTMLElement).matches('textarea, input')) go(e.key === 'ArrowLeft' ? -1 : 1);
      }}
    >
      <ApprovalCard key={a.id} a={a} agent={name(a.agent)} now={now} onChanged={onChanged} />
      {list.length > 1 && (
        <div className="row deck-nav">
          <button className="icon-btn" onClick={() => go(-1)} aria-label="Previous request">
            ‹
          </button>
          <span className="muted small">
            {at + 1}/{list.length}
          </span>
          <button className="icon-btn" onClick={() => go(1)} aria-label="Next request">
            ›
          </button>
        </div>
      )}
    </div>
  );
}

function ApprovalCard({ a, agent, now, onChanged }: { a: Approval; agent: string; now: number; onChanged: () => void }) {
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [comment, setComment] = useState('');
  const [commenting, setCommenting] = useState(false);
  const [menu, setMenu] = useState(false);
  const [details, setDetails] = useState(a.cls === 'A' || a.category === 'vault_write');
  // задержка — заново при каждой смене содержимого
  useEffect(() => {
    setArmed(false);
    const t = setTimeout(() => setArmed(true), ARM_MS);
    return () => clearTimeout(t);
  }, [a.id, a.detailsHash]);

  const send = async (body: { decision?: 'approve' | 'deny'; scope?: 'once' | 'task'; answer?: string }) => {
    setBusy(body.decision === 'deny' ? 'Denying…' : body.decision ? 'Approving…' : 'Sending…');
    setError(null);
    try {
      await api(`/approvals/${a.id}/answer`, { method: 'POST', body: { ...body, ...(comment.trim() && body.answer === undefined && { answer: comment.trim() }), expectHash: a.detailsHash } });
      notify(body.decision === 'deny' ? 'Denied' : body.decision ? 'Approved' : 'Answered');
    } catch (e) {
      setBusy(null);
      const msg = (e as Error).message;
      setError(msg);
      if (/changed/i.test(msg)) onChanged(); // новое содержимое → новая задержка
    }
  };
  const isA = a.cls === 'A';
  const act = a.kind === 'permission' && a.details ? ((JSON.parse(a.details) as { input?: { command?: string } }).input?.command ?? a.text) : a.text;
  const off = !armed || !!busy;

  return (
    <div
      className={`approval-card${armed ? '' : ' arming'}`}
      onKeyDown={(e) => {
        // Enter — только внутри карточки и только серая зона; никаких глобальных хоткеев на approve
        if (e.key === 'Enter' && !isA && a.kind !== 'question' && a.kind !== 'plan' && !off && !(e.target as HTMLElement).matches('textarea, input, button, a')) void send({ decision: 'approve', scope: 'once' });
      }}
    >
      <div className="row nowrap">
        <Entity agent={a.agent} size={36} />
        <div className="grow">
          <strong>{agent}</strong> <span className="muted small">{a.kind === 'question' ? 'asks' : 'wants'} · {waited(a.createdAt, now)}</span>
        </div>
        {isA && <span className="badge class-a">needs a hold</span>}
      </div>
      <div className="approval-what">{act}</div>
      {a.reason && <div className="small muted">Why: {a.reason}</div>}
      {a.taskId && (
        <a className="link small" href={`#/task/${a.taskId}`} onClick={() => closeIsland()}>
          Open the task
        </a>
      )}
      {a.details && a.kind !== 'permission' && a.kind !== 'plan' && (
        <div className="approval-details">
          {!isA && (
            <button className="link small" onClick={() => setDetails(!details)} aria-expanded={details}>
              {details ? 'Hide details' : 'Details'}
            </button>
          )}
          {details && <pre className="stat">{a.details}</pre>}
        </div>
      )}
      {a.kind === 'question' && (
        <>
          {a.options && (
            <div className="row">
              {a.options.map((o) => (
                <button key={o} className="chip" disabled={off} onClick={() => void send({ answer: o })}>
                  {o}
                </button>
              ))}
            </div>
          )}
          <textarea rows={2} placeholder="Your answer" value={comment} onChange={(e) => setComment(e.target.value)} />
          <button disabled={off || !comment.trim()} onClick={() => void send({ answer: comment.trim() })}>
            {busy ?? 'Answer'}
          </button>
        </>
      )}
      {a.kind === 'plan' && (
        <a className="button-like" href={`#/approvals/${a.id}`} onClick={() => closeIsland()}>
          Review the plan in Inbox
        </a>
      )}
      {(a.kind === 'approval' || a.kind === 'permission') && (
        <>
          {commenting && <textarea rows={2} placeholder="Why not? (optional)" value={comment} onChange={(e) => setComment(e.target.value)} autoFocus />}
          <div className="row nowrap approval-actions">
            {isA ? (
              <HoldButton disabled={off} label={busy ?? 'Hold to approve'} ariaLabel={`Hold to allow ${agent} to ${a.text} once`} onDone={() => void send({ decision: 'approve' })} />
            ) : (
              <button className="grow" disabled={off} onClick={() => void send({ decision: 'approve', scope: 'once' })} aria-label={`Allow ${agent} to ${act} once`}>
                {busy ?? 'Allow once'}
              </button>
            )}
            {!isA && a.kind === 'permission' && a.taskId && (
              <span className="menu-wrap">
                <button className="secondary icon-btn" disabled={off} onClick={() => setMenu(!menu)} aria-label="More options" aria-expanded={menu}>
                  ⋯
                </button>
                {menu && (
                  <span className="menu" role="menu">
                    <button role="menuitem" className="secondary" onClick={() => (setMenu(false), void send({ decision: 'approve', scope: 'task' }))} aria-label={`Allow ${agent} everything in ${a.category} until the task ends`}>
                      Allow for this task
                    </button>
                  </span>
                )}
              </span>
            )}
            <button className="danger" disabled={!!busy} onClick={() => void send({ decision: 'deny' })} aria-label={`Deny ${agent}: ${a.text}`}>
              Deny
            </button>
            {!commenting && (
              <button className="link small" onClick={() => setCommenting(true)}>
                Comment
              </button>
            )}
          </div>
        </>
      )}
      {error && <p className="error small">{/changed/i.test(error) ? 'Request changed — review again' : error}</p>}
      <a className="link small" href={`#/approvals/${a.id}`} onClick={() => closeIsland()}>
        Open in Inbox
      </a>
    </div>
  );
}

/** Класс A: только удержанием 800 мс с заполняющейся рамкой; отпустил раньше — ничего. */
export function HoldButton({ label, ariaLabel, disabled, onDone }: { label: string; ariaLabel: string; disabled: boolean; onDone: () => void }) {
  const [holding, setHolding] = useState(false);
  const timer = useRef(0);
  const start = () => {
    if (disabled || timer.current) return;
    setHolding(true);
    timer.current = window.setTimeout(() => {
      timer.current = 0;
      setHolding(false);
      onDone();
    }, HOLD_MS);
  };
  const stop = () => {
    clearTimeout(timer.current);
    timer.current = 0;
    setHolding(false);
  };
  useEffect(() => stop, []);
  return (
    <button
      className={`hold grow${holding ? ' holding' : ''}`}
      disabled={disabled}
      aria-label={ariaLabel}
      onPointerDown={(e) => (e.preventDefault(), start())}
      onPointerUp={stop}
      onPointerLeave={stop}
      onPointerCancel={stop}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(e) => (e.key === ' ' || e.key === 'Enter') && !e.repeat && (e.preventDefault(), start())}
      onKeyUp={(e) => (e.key === ' ' || e.key === 'Enter') && stop()}
    >
      <i className="hold-fill" aria-hidden="true" />
      <span>{label}</span>
    </button>
  );
}

/** Composer: что сделать с файлами и куда — чат, новая задача или задача в работе. Без Send ничего не запускается. */
function ComposerView({ c, agent }: { c: Composer; agent: AgentView | null }) {
  const name = agent?.name ?? c.agent;
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      await sendComposer(text.trim(), 'chat', false, name);
    } catch (e) {
      setBusy(false);
      setError((e as Error).message);
    }
  };
  return (
    <div className="island-open composer">
      <div className="row nowrap">
        <Entity agent={c.agent} size={36} />
        <strong className="grow">For {name}</strong>
        <button className="link small" onClick={() => (closeComposer(), notify(`Saved as a draft — it waits in Inbox`))}>
          Later
        </button>
      </div>
      <ul className="composer-files">
        {c.files.map((f) => (
          <li key={f.id}>
            {f.previewUrl ? <img src={`/api${f.previewUrl}`} alt="" /> : <span className="file-icon">{f.name.split('.').pop()?.toUpperCase()}</span>}
            <span className="grow ellipsis">{f.name}</span>
            <span className="muted small">{kb(f.size)}</span>
            <button className="icon-btn" onClick={() => removeDraft(f.id)} aria-label={`Remove ${f.name}`}>
              ×
            </button>
          </li>
        ))}
      </ul>
      <textarea
        rows={2}
        placeholder={`What should ${name} do with it?`}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onPaste={(e) => {
          const files = [...e.clipboardData.files];
          if (files.length) (e.preventDefault(), void giveFiles(c.agent, files));
        }}
        autoFocus={fine}
      />
      <button disabled={busy || !c.files.length} onClick={() => void send()}>
        {busy ? 'Sending…' : 'Send'}
      </button>
      {error && <p className="error small">{error}</p>}
    </div>
  );
}
