import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import type { AgentEvent, TaskStatus } from '@kityz/core';
import type { Approval } from '@kityz/core';
import { clockLeft } from '@kityz/sprites';
import { api, upsert, useApi, useLive, type AgentView, type EngineView, type Job as JobT, type Machine, type Message, type Task } from './api.ts';
import { Pending } from './approvals.tsx';
import { EVENT_VERB, CREW_GROUPS, agentState, crewState, eventText, hhmm } from './agentState.ts';
import { addEvents, isNearBottom, type FeedItem } from './feed.ts';
import { Entity } from './entities/Entity.tsx';
import { ACCEPT } from '@kityz/core';
import { dropTarget } from './cats/attach.ts';
import { giveFiles, island, removeDraft, sendComposer, useIsland } from './island/store.ts';
import { Mic } from './voice/Mic.tsx';
import { PaperclipIcon, autoGrow } from './icons.tsx';
import { useTick } from './cats/party.tsx';
import { Empty } from './cats/Empty.tsx';
import { agentLabel } from './entities/agents.ts';
import { chatsChanged, markRead, useChatSummary } from './chatSummary.ts';

const ENGINE_LABEL = { claude: 'Claude', codex: 'Codex' } as const;

/** Слот сущности; состояние — в catStore. Работает — вокруг рамка трекинга. */
function Avatar({ agent, size = 64 }: { agent: AgentView; size?: number }) {
  return (
    <div className="avatar" data-agent={agent.id}>
      <Entity agent={agent.id} size={size} />
    </div>
  );
}

const EngineBadge = ({ engine }: { engine: keyof typeof ENGINE_LABEL | null }) =>
  engine ? <span className={`badge engine-${engine}`}>{ENGINE_LABEL[engine]}</span> : null;

/** Держит список прокрученным вниз, пока пользователь сам не ушёл вверх. */
export function useStickToBottom<T extends HTMLElement>(dep: unknown) {
  const ref = useRef<T>(null);
  const stick = useRef(true);
  useLayoutEffect(() => {
    if (stick.current && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [dep]);
  const onScroll = () => {
    if (ref.current) stick.current = isNearBottom(ref.current);
  };
  return { ref, onScroll };
}

// ---------------- Команда ----------------

export function Team() {
  const { data: agents, setData, error } = useApi<AgentView[]>('/agents');
  useLive((d) => {
    if (d.type === 'agent.updated') setData((list) => list && list.map((a) => (a.id === d.data.id ? d.data : a)));
    if (d.type === 'job.event')
      setData((list) => list && list.map((a) => (a.jobId === d.data.jobId ? { ...a, lastEvent: { seq: d.data.seq, at: d.data.at, event: d.data.event } } : a)));
  });
  const { data: approvals, setData: setApprovals } = useApi<Approval[]>('/approvals?status=pending');
  useLive((d) => { if (d.type === 'approval.updated') setApprovals((list) => [...(list ?? []).filter((a) => a.id !== d.data.id), ...(d.data.status === 'pending' ? [d.data] : [])]); });
  const working = agents?.filter((a) => crewState(a, approvals?.some((approval) => approval.agent === a.id)) === 'Working').length ?? 0;
  const { data: machines, setData: setMachines } = useApi<Machine[]>('/machines');
  useLive((d) => d.type === 'machine.updated' && setMachines((list) => upsert(list, d.data)));
  const { data: engines, setData: setEngines } = useApi<EngineView[]>('/engines');
  useLive((d) => d.type === 'engine.updated' && setEngines(d.data));
  const now = useTick(30_000);
  // спящий агент: отсчёт до ближайшего сброса лимита
  const reset = engines?.filter((e) => e.state === 'exhausted' && e.resetAt).map((e) => e.resetAt!).sort()[0];
  if (error) return <p className="error">{error}</p>;
  return (
    <>
      <header className="screen-head">
        <h1>Crew</h1>
        <div className="row muted small">
          <span className="hud-count">{agents ? `${working} working · ${agents.length} total` : '…'}</span>
          <a href="#/chat/team" className="link">
            Team channel →
          </a>
        </div>
      </header>
      {machines && !machines.some((m) => m.online) && (
        <div className="offline-banner">
          <strong>No runner online — agents can't start.</strong>
          <span className="muted">
            Messages and tasks wait in the queue. Start the runner on the PC: <code>npm run dev:runner</code>
          </span>
        </div>
      )}
      {!agents && <p className="muted">Loading crew...</p>}
      {agents && CREW_GROUPS.map((group) => (
        <section className="crew-group" key={group.name}>
          <h2>{group.name}</h2>
          <ul className="crew-grid">
            {group.ids.map((id, index) => {
              const a = agents.find((item) => item.id === id);
              if (!a) return null;
              const state = crewState(a, approvals?.some((approval) => approval.agent === a.id));
              const task = a.taskTitle && !a.taskTitle.startsWith('Chat with') ? a.taskTitle : 'No current task';
              return (
                <li key={a.id} style={{ '--crew-index': index } as React.CSSProperties}>
                  <a className="crew-card" data-agent={a.id} data-state={state.split(' ')[0]!.toLowerCase()} data-working={state === 'Working' || undefined} href={`#/chat/${a.id}`} {...dropTarget(a.id, agentLabel(a.id))}>
                    <Entity agent={a.id} size={72} />
                    <span className="crew-card-body">
                      <span className="crew-card-name ellipsis"><strong>{agentLabel(a.id)}</strong><span> - {a.role}</span></span>
                      <CrewModel agent={a} />
                      <span className="crew-state"><span className="crew-state-dot" />{state}{a.wait?.code === 'engine_exhausted' && reset && ` - resets in ${clockLeft(reset, now)}`}</span>
                      <span className="crew-card-task ellipsis">{task}</span>
                    </span>
                  </a>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </>
  );
}

// ---------------- Чат ----------------

function CrewModel({ agent }: { agent: AgentView }) {
  const { data } = useApi<ChatPick>(`/agents/${agent.id}/chat-model`);
  const engine = data?.engine ?? agent.engine;
  return <span className="muted small ellipsis">{engine ? (ENGINE_LABEL[engine as keyof typeof ENGINE_LABEL] ?? engine) : 'Auto'} - {data?.model ?? 'Default model'}</span>;
}

export function ChatPicker() {
  const { data: agents } = useApi<AgentView[]>('/agents');
  return (
    <section className="cards">
      {agents?.map((a) => (
        <a key={a.id} className="card agent" href={`#/chat/${a.id}`}>
          <Avatar agent={a} />
          <div className="grow">
            <strong>{agentLabel(a.id)}</strong>
            <div className="muted">{a.role}</div>
          </div>
        </a>
      ))}
      <a className="card agent" href="#/chat/team">
        <div className="avatar team-avatar" aria-hidden>
          #
        </div>
        <div className="grow">
          <strong>Team channel</strong>
          <div className="muted">Shared messages and agents talking to each other</div>
        </div>
      </a>
    </section>
  );
}

/** Канал команды: только чтение. Личное сообщение агенту — «Dev → Life». */
export function TeamChannel() {
  const { data: messages, setData: setMessages } = useApi<Message[]>('/team/messages?limit=100');
  const { data: agents } = useApi<AgentView[]>('/agents');
  useLive((d) => d.type === 'message.created' && d.data.thread === 'team' && setMessages((m) => (m && !m.some((x) => x.id === d.data.id) ? [...m, d.data] : m)));
  const scroll = useStickToBottom<HTMLDivElement>(messages?.length);
  const name = (id: string) => (agents?.some((a) => a.id === id) ? agentLabel(id) : id);
  return (
    <section className="chat">
      <header className="chat-head">
        <span className="side-hash team-hash" aria-hidden="true">#</span>
        <div className="grow">
          <h1>Team channel</h1>
          <div className="muted small">Agents talk to each other here</div>
        </div>
      </header>
      <div className="messages" ref={scroll.ref} onScroll={scroll.onScroll} tabIndex={0} aria-label="Messages">
        {messages?.map((m) => (
          <div key={m.id} className="msg from-agent msg-team">
            <Entity agent={m.author} size={28} state="idle" />
            <div className="msg-body">
              <div className="msg-who">
                <strong>{name(m.author)}</strong>
                {m.recipient && <span className="muted"> to {name(m.recipient)}</span>}
              </div>
              {m.text}
            </div>
          </div>
        ))}
        {messages?.length === 0 && <Empty agent="lead" clip="sit">The agents have not said anything yet.</Empty>}
      </div>
    </section>
  );
}

/** Модель чата, как в Hermes: Auto — движок и класс модели персоны; Codex без имени — модель по умолчанию его аккаунта. */
const CHAT_MODELS: [string, string][] = [
  ['', 'Auto'],
  ['claude:sonnet', 'Claude Sonnet'],
  ['claude:opus', 'Claude Opus'],
  ['claude:haiku', 'Claude Haiku'],
  ['codex:', 'ChatGPT (Codex)'],
];
/** Усилие рассуждения: дольше думает — точнее, но дороже и медленнее. */
export const EFFORTS: [string, string][] = [
  ['', 'Effort: auto'],
  ['low', 'Low'],
  ['medium', 'Medium'],
  ['high', 'High'],
  ['xhigh', 'Extra high'],
  ['max', 'Max'],
];
/** У сессии движок, модель и усилие обязательны: без Auto, у Codex — конкретная модель. */
export const SESSION_MODELS: [string, string][] = [...CHAT_MODELS.slice(1, 4), ['codex:gpt-5.5', 'Codex GPT-5.5']];
export type ChatPick = { engine: string | null; model: string | null; effort: string | null };
/** Списки модели и усилия; значение и запись — у вызывающего экрана. */
export function ModelSelects({ pick, onChange, session = false }: { pick: ChatPick; onChange: (p: ChatPick) => void; session?: boolean }) {
  const models = session ? SESSION_MODELS : CHAT_MODELS;
  const value = pick.engine ? `${pick.engine}:${pick.model ?? ''}` : '';
  const choose = (v: string) => {
    const [engine, model] = v.split(':');
    onChange({ engine: engine || null, model: model || null, effort: pick.effort });
  };
  return (
    <>
      <select className="small chat-model" value={value} onChange={(e) => choose(e.target.value)} aria-label="Model for this chat" title="Model for this chat: the next reply uses it">
        {models.map(([v, label]) => (
          <option key={v} value={v}>
            {label}
          </option>
        ))}
        {value && !models.some(([v]) => v === value) && <option value={value}>{value.replace(':', ' · ')}</option>}
      </select>
      <select className="small chat-model" value={pick.effort ?? ''} onChange={(e) => onChange({ engine: pick.engine, model: pick.model, effort: e.target.value || null })} aria-label="Reasoning effort" title="How hard the model thinks: higher is more careful, slower and costs more">
        {(session ? EFFORTS.slice(1) : EFFORTS).map(([v, label]) => (
          <option key={v} value={v}>
            {label}
          </option>
        ))}
      </select>
    </>
  );
}
function ModelPick({ agent, onError }: { agent: string; onError: (e: string | null) => void }) {
  const { data, setData } = useApi<ChatPick>(`/agents/${agent}/chat-model`);
  const save = (body: ChatPick) => {
    setData(body);
    void api(`/agents/${agent}/chat-model`, { method: 'PUT', body }).then(() => onError(null), (e: Error) => onError(e.message));
  };
  return <ModelSelects pick={data ?? { engine: null, model: null, effort: null }} onChange={save} />;
}

export function Chat({ id, chat = null }: { id: string; chat?: string | null }) {
  const thread = chat ? `${id}:${chat}` : id;
  const { data: messages, setData: setMessages, reload } = useApi<Message[]>(`/agents/${id}/messages?limit=100${chat ? `&chat=${encodeURIComponent(chat)}` : ''}`);
  const { data: agents, setData: setAgents } = useApi<AgentView[]>('/agents');
  const [live, setLive] = useState<AgentEvent | null>(null);
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const agent = agents?.find((a) => a.id === id);
  // файлы для этого агента (скрепка, вставка, бросок на кота) — плашками над полем, уходят вместе с сообщением
  useIsland();
  const composer = island().composer;
  const drafts = composer?.agent === id ? composer.files : [];
  const { data: pending, setData: setPending } = useApi<Approval[]>('/approvals?status=pending');
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  // Legal (5.6): тот же документ уже разбирали — открыть заметку или разобрать снова
  const [seen, setSeen] = useState<Record<string, { reviewedAt?: string; notePath?: string | null }>>({});
  useEffect(() => {
    if (id !== 'legal') return;
    for (const f of drafts) if (f.sha256 && !(f.sha256 in seen)) void api<{ reviewedAt?: string; notePath?: string | null }>(`/legal/seen/${f.sha256}`).then((r) => setSeen((s) => ({ ...s, [f.sha256!]: r })), () => {});
  }, [id, drafts.map((f) => f.id).join()]);
  const dave = id === 'legal' && drafts.length > 0;
  const again = dave ? drafts.map((f) => f.sha256 && seen[f.sha256]).find((r) => r && r.reviewedAt) : undefined;

  useLive((d) => {
    if (d.type === 'approval.updated') setPending((list) => [...(list ?? []).filter((a) => a.id !== d.data.id), ...(d.data.status === 'pending' ? [d.data] : [])]);
    if (d.type === 'message.created' && d.data.thread === thread) setMessages((m) => (m && !m.some((x) => x.id === d.data.id) ? [...m, d.data] : m));
    if (d.type === 'agent.updated' && d.data.id === id) setAgents((list) => list && list.map((a) => (a.id === id ? d.data : a)));
    if (d.type === 'job.event' && d.data.jobId === agent?.jobId) setLive(d.data.event);
  });
  useEffect(() => setLive(null), [agent?.jobId]);
  const scroll = useStickToBottom<HTMLDivElement>(messages?.length);
  // открытый чат — прочитан: при входе, на каждом новом сообщении и когда вкладка снова видна
  useEffect(() => {
    if (messages) markRead(thread);
  }, [thread, messages?.length]);
  useEffect(() => {
    const f = () => markRead(thread);
    document.addEventListener('visibilitychange', f);
    return () => document.removeEventListener('visibilitychange', f);
  }, [thread]);

  const send = async (e: FormEvent) => {
    e.preventDefault();
    const t = text.trim();
    if (!t && !drafts.length) return;
    setText('');
    setError(null);
    if (drafts.length) await sendComposer(t, 'chat', false, agentLabel(id), chat).catch((err: Error) => (setText(t), setError(err.message)));
    else await api(`/agents/${id}/messages`, { method: 'POST', body: { text: t, ...(chat && { chat }) } }).catch((err: Error) => setError(err.message));
    reload(); // на случай, если WebSocket сейчас не на связи
  };

  const working = agent?.state === 'working';
  // стоп: снять запуск агента (в очереди — сразу; идущий — раннер останавливает, а если машина недоступна
  // или раннер молчит — сервер закрывает запуск сам). Чужую задачу (не этот чат) — только после вопроса
  const [stopping, setStopping] = useState(false);
  const stop = () => {
    if (!agent?.jobId) return;
    const chatJob = !agent.taskTitle || agent.taskTitle.startsWith('Chat with');
    if (!chatJob && !confirm(`Stop ${agentLabel(agent.id)} working on "${agent.taskTitle}"?`)) return;
    setStopping(true);
    void api(`/jobs/${agent.jobId}/cancel`, { method: 'POST' })
      .catch((err: Error) => setError(err.message))
      .finally(() => setStopping(false));
  };
  // запуск без новостей дольше 10 минут — подсказка, что он, похоже, завис
  const quietSince = working && agent.lastEvent && Date.now() - Date.parse(agent.lastEvent.at) > 10 * 60_000 ? agent.lastEvent.at : null;
  return (
    <div className="chat-layout">
    <section className="chat">
      <header className="chat-head" {...(agent && dropTarget(agent.id, agentLabel(agent.id)))}>
        <Entity agent={id} size={40} />
        <div className="grow">
          <h1>{agentLabel(id)}</h1>
          <div className="muted small ellipsis">
            {agent?.role}
            {agent && ` · ${crewState(agent, pending?.some((approval) => approval.agent === agent.id))}`}
          </div>
          <div className="chat-head-model"><ModelPick agent={id} onError={setError} /></div>
        </div>
        <button className="small secondary context-toggle" aria-expanded={contextOpen} aria-controls="agent-context" onClick={() => setContextOpen((o) => !o)}>
          Context
        </button>
      </header>
      <ChatTabs agent={id} chat={chat} onError={setError} />
      {memoryOpen && <MemoryPanel agent={id} />}
      {pending
        ?.filter((a) => a.agent === id)
        .map((a) => (
          <Pending key={a.id} a={a} agent={agentLabel(id)} focused={false} />
        ))}
      <div className="messages" ref={scroll.ref} onScroll={scroll.onScroll} tabIndex={0} aria-label="Messages">
        {messages?.map((m) => (
          <div key={m.id} className={`msg from-${m.author === 'me' ? 'me' : m.author === 'system' ? 'system' : 'agent'}`}>
            {m.text}
          </div>
        ))}
        {messages?.length === 0 && <Empty agent={id} clip="sit">Channel open. Say hi to {agentLabel(id)}.</Empty>}
      </div>
      {working && (
        <div className="typing">
          <span className="dots" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>{' '}
          <span className="ellipsis">
            {agentLabel(agent.id)} {agent.wait ? `is waiting: ${agent.wait.text}` : agentState(live ?? agent.lastEvent?.event).text}
            {agent.taskTitle && !agent.taskTitle.startsWith('Chat with') && <span className="muted"> · {agent.taskTitle}</span>}
            {quietSince && <span className="warn"> · no news since {hhmm(quietSince)}</span>}
          </span>
          {agent.jobId && (
            <a className="small" href={`#/jobs/${agent.jobId}`}>
              feed
            </a>
          )}
          <button type="button" className="small secondary chat-stop" disabled={stopping || !agent.jobId} onClick={stop} title="Stop this run">
            {stopping ? 'Stopping…' : 'Stop'}
          </button>
        </div>
      )}
      {error && <p className="error">{error}</p>}
      {dave && drafts.some((f) => f.mime.startsWith('image/')) && <p className="muted small chat-hint">This is a scan: if local OCR finds bank, card or tax numbers on it, Claude gets only the masked text; otherwise the image goes to Claude. Send to continue.</p>}
      {again && (
        <p className="muted small chat-hint">
          Reviewed on {again.reviewedAt!.slice(8, 10)}.{again.reviewedAt!.slice(5, 7)} — {again.notePath ? <a href={`#/notes/${encodeURIComponent(again.notePath)}`}>open the note</a> : 'see Legal'} or Send to review again.
        </p>
      )}
      {drafts.length > 0 && (
        <ul className="composer-files chat-drafts" aria-label="Files to send">
          {drafts.map((f) => (
            <li key={f.id}>
              {f.previewUrl ? <img src={`/api${f.previewUrl}`} alt="" /> : <span className="file-icon">{f.name.split('.').pop()?.toUpperCase()}</span>}
              <span className="grow ellipsis">{f.name}</span>
              <button type="button" className="icon-btn" onClick={() => removeDraft(f.id)} aria-label={`Remove ${f.name}`}>
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      <form className="composer" onSubmit={send} {...(agent && dropTarget(agent.id, agentLabel(agent.id)))}>
        {agent && (
          <label className="composer-attach" title="Attach photos or files" aria-label="Attach photos or files" role="button" tabIndex={0} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), e.currentTarget.querySelector('input')?.click())}>
            <PaperclipIcon />
            <input type="file" hidden multiple accept={ACCEPT} onChange={(e) => (void giveFiles(agent.id, [...(e.target.files ?? [])]), (e.target.value = ''))} />
          </label>
        )}
        {/* голос в чате: цель — этот агент, текст в поле, отправка — моим Send */}
        <Mic onResult={(r) => setText((t) => (t.trim() ? `${t.trim()} ${r.text}` : r.text))} />
        <textarea
          rows={1}
          ref={autoGrow}
          value={text}
          placeholder={id === 'legal' ? 'Attach a letter or contract' : 'Message'}
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => {
            // фото из буфера (скриншот, «Вставить» на iPhone) — во вложения, как перетаскивание на кота
            const files = [...e.clipboardData.files];
            if (files.length && agent) (e.preventDefault(), void giveFiles(agent.id, files));
          }}
          onKeyDown={(e) => e.key === 'Enter' && !e.shiftKey && (e.preventDefault(), e.currentTarget.form?.requestSubmit())}
        />
        <button type="submit" disabled={!text.trim() && !drafts.length} aria-label="Send">
          ↑
        </button>
      </form>
      {/* под полем ввода, как в привычных чатах: модель следующего ответа */}

    </section>
    {agent && <>
      {contextOpen && <button className="context-scrim" aria-label="Close context" onClick={() => setContextOpen(false)} />}
      <AgentContext agent={agent} onMemory={() => { setMemoryOpen((o) => !o); setContextOpen(false); }} memoryOpen={memoryOpen} open={contextOpen} onClose={() => setContextOpen(false)} />
    </>}
    </div>
  );
}

/**
 * Чаты агента по темам: «General» и свои («Economics», «Deutsch»), у каждого своя переписка.
 * Капсулы листаются вбок, «+» всегда виден справа. Новое имя и переименование — прямо в полоске, без окон.
 * Нажать на открытый чат ещё раз — меню: переименовать или убрать.
 */
function ChatTabs({ agent, chat, onError }: { agent: string; chat: string | null; onError: (e: string) => void }) {
  const { data: chats, reload: reloadChats } = useApi<{ id: string; name: string }[]>(`/agents/${agent}/chats`);
  const reload = () => (reloadChats(), chatsChanged());
  const summary = useChatSummary()?.find((s) => s.agent === agent);
  const badge = (n: number | undefined) => (n ? <span className="chat-tab-count" aria-label={`${n} unread`}>{n > 99 ? '99+' : n}</span> : null);
  const [editing, setEditing] = useState<string | null>(null); // 'new' или id переименовываемого чата
  const [name, setName] = useState('');
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [sure, setSure] = useState(false);
  const strip = useRef<HTMLElement>(null);
  const current = chats?.find((c) => c.id === chat);
  // открытый чат и поле ввода — в зоне видимости полоски
  useEffect(() => {
    const el = strip.current?.querySelector<HTMLElement>(editing ? '.chat-tab-input' : '[aria-current]');
    const box = strip.current;
    if (!el || !box) return;
    // прокручиваем, только если капсула не видна целиком (иначе General уезжает за край без причины)
    const left = el.offsetLeft - box.offsetLeft;
    if (left < box.scrollLeft) box.scrollTo({ left: Math.max(0, left - 12), behavior: 'smooth' });
    else if (left + el.offsetWidth > box.scrollLeft + box.clientWidth - 28) box.scrollTo({ left: left + el.offsetWidth - box.clientWidth + 40, behavior: 'smooth' });
  }, [chat, chats?.length, editing]);
  const close = () => (setMenu(null), setSure(false));
  const save = () => {
    const n = name.trim();
    const was = editing;
    setEditing(null);
    if (!n || !was) return;
    if (was === 'new') void api<{ id: string }>(`/agents/${agent}/chats`, { method: 'POST', body: { name: n } }).then((c) => (reload(), (location.hash = `#/chat/${agent}/${c.id}`)), (e: Error) => onError(e.message));
    else if (n !== chats?.find((c) => c.id === was)?.name) void api(`/agents/${agent}/chats/${was}`, { method: 'PATCH', body: { name: n } }).then(reload, (e: Error) => onError(e.message));
  };
  const field = (
    <input
      className="chat-tab-input"
      autoFocus
      value={name}
      placeholder="Topic, e.g. Economics"
      aria-label="Chat name"
      maxLength={60}
      enterKeyHint="done"
      onChange={(e) => setName(e.target.value)}
      onBlur={save}
      onKeyDown={(e) => {
        if (e.key === 'Enter') (e.preventDefault(), e.currentTarget.blur());
        if (e.key === 'Escape') (setName(''), setEditing(null));
      }}
    />
  );
  return (
    <div className="chat-tabs-row">
      <nav className="chat-tabs" ref={strip} aria-label="Chats">
        <a href={`#/chat/${agent}`} className={chat ? '' : 'on'} aria-current={chat ? undefined : 'page'}>
          General
          {chat && badge(summary?.unread)}
        </a>
        {chats?.map((c) =>
          editing === c.id ? (
            <span key={c.id}>{field}</span>
          ) : c.id === chat ? (
            <button
              key={c.id}
              type="button"
              className="on"
              aria-current="page"
              aria-haspopup="menu"
              aria-expanded={!!menu}
              title="Rename or remove"
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                setSure(false);
                setMenu(menu ? null : { x: Math.min(r.left, innerWidth - 216), y: r.bottom + 6 });
              }}
            >
              {c.name}
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="m7 10 5 5 5-5" />
              </svg>
            </button>
          ) : (
            <a key={c.id} href={`#/chat/${agent}/${c.id}`}>
              {c.name}
              {badge(summary?.chats.find((x) => x.id === c.id)?.unread)}
            </a>
          ),
        )}
        {editing === 'new' && field}
      </nav>
      <button type="button" className="chat-tab-add" aria-label="New chat" title="New chat" onClick={() => (setName(''), setEditing('new'))}>
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <path d="M12 5v14M5 12h14" />
        </svg>
      </button>
      {menu &&
        current &&
        createPortal(
          <>
            <button type="button" className="chat-tab-scrim" aria-label="Close" onClick={close} />
            <div className="chat-tab-menu" role="menu" style={{ left: Math.max(12, menu.x), top: menu.y }}>
              <button role="menuitem" onClick={() => (close(), setName(current.name), setEditing(current.id))}>
                Rename
              </button>
              <button
                role="menuitem"
                className="danger-item"
                onClick={() => {
                  if (!sure) return setSure(true);
                  close();
                  void api(`/agents/${agent}/chats/${current.id}`, { method: 'DELETE' }).then(() => (reload(), (location.hash = `#/chat/${agent}`)), (e: Error) => onError(e.message));
                }}
              >
                {sure ? 'Tap again to remove' : 'Remove chat'}
              </button>
              <p className="muted small">Removing hides the chat; messages stay and come back with a chat of the same name.</p>
            </div>
          </>,
          document.body,
        )}
    </div>
  );
}

const OPEN: TaskStatus[] = ['in_progress', 'blocked', 'review', 'backlog', 'proposed'];

/** Контекст разговора (десктоп, справа от чата): что агент делает сейчас, его открытые задачи, ветки, память. */
function AgentContext({ agent, onMemory, memoryOpen, open: sheetOpen, onClose }: { agent: AgentView; onMemory: () => void; memoryOpen: boolean; open: boolean; onClose: () => void }) {
  const { data: tasks, setData } = useApi<Task[]>(`/tasks?assignee=${agent.id}`);
  useLive((d) => d.type === 'task.updated' && d.data.assignee === agent.id && setData((list) => upsert(list, d.data)));
  const open = (tasks ?? []).filter((t) => OPEN.includes(t.status)).sort((a, b) => OPEN.indexOf(a.status) - OPEN.indexOf(b.status)).slice(0, 8);
  const done = (tasks ?? []).filter((t) => t.status === 'done').slice(0, 3);
  const s = agentState(agent.lastEvent?.event);
  return (
    <aside id="agent-context" className={`chat-context ${sheetOpen ? 'is-open' : ''}`} aria-label={`${agentLabel(agent.id)} context`} onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }}>
      <div className="context-sheet-head"><h2>Context</h2><button className="small secondary" onClick={onClose}>Close</button></div>
      <section>
        <h2>Now</h2>
        <p className={`state tone-${s.tone}`}>
          <span className="dot" /> {agent.wait?.text ?? agent.status?.text ?? (agent.state === 'working' ? s.text : 'free')}
        </p>
        {agent.state === 'working' && agent.taskTitle && <p className="ellipsis">{agent.taskTitle}</p>}
        <dl className="kv">
          <dt>Engine</dt>
          <dd>{agent.engine ?? 'auto'}</dd>
          <dt>Workspace</dt>
          <dd>{agent.workdir === 'readonly' ? 'read only' : 'can edit'}</dd>
        </dl>
        {agent.jobId && <a href={`#/jobs/${agent.jobId}`}>Open the live feed</a>}
      </section>
      <section>
        <h2>Open tasks {tasks && <span className="muted">{open.length}</span>}</h2>
        {open.length === 0 && <p className="muted">Nothing open. Ask in the chat or add a task on the Board.</p>}
        <ul className="ctx-tasks">
          {open.map((t) => (
            <li key={t.id}>
              <a href={`#/task/${t.id}`} className="ellipsis">{t.title}</a>
              <span className="muted small">{STATUS_RU[t.status]}{t.branch ? ` · ${t.branch.replace(/^kityz\//, '')}` : ''}</span>
            </li>
          ))}
        </ul>
        {done.length > 0 && (
          <>
            <h2>Recently done</h2>
            <ul className="ctx-tasks">
              {done.map((t) => (
                <li key={t.id}>
                  <a href={`#/task/${t.id}`} className="ellipsis">{t.title}</a>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>
      <section>
        <h2>Memory</h2>
        <p className="muted">What {agentLabel(agent.id)} remembers about you and the work.</p>
        <button className="small secondary" onClick={onMemory}>{memoryOpen ? 'Back to chat' : 'Open memory'}</button>
      </section>
    </aside>
  );
}

// ---------------- Задачи ----------------

const STATUS_RU: Record<TaskStatus, string> = { proposed: 'proposed', backlog: 'backlog', in_progress: 'in progress', review: 'in review', done: 'done', blocked: 'blocked', cancelled: 'cancelled' };

export function Tasks() {
  const { data: tasks, setData } = useApi<Task[]>('/tasks');
  const { data: agents } = useApi<AgentView[]>('/agents');
  const [who, setWho] = useState<'all' | 'me' | 'agents'>('all');
  const [status, setStatus] = useState<TaskStatus | ''>('');
  const [error, setError] = useState<string | null>(null);
  useLive((d) => d.type === 'task.updated' && setData((list) => (list ? [d.data, ...list.filter((t) => t.id !== d.data.id)] : list)));

  const name = (a: string) => (a === 'me' ? 'me' : agents?.some((x) => x.id === a) ? agentLabel(a) : a);
  const shown = (tasks ?? []).filter((t) => (who === 'all' || (who === 'me') === (t.assignee === 'me')) && (!status || t.status === status));

  const run = async (t: Task) => {
    setError(null);
    try {
      const job = await api<JobT>(`/tasks/${t.id}/run`, { method: 'POST' });
      location.hash = `#/jobs/${job.id}`;
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const toggle = (t: Task) => api<Task>(`/tasks/${t.id}`, { method: 'PATCH', body: { status: t.status === 'done' ? 'backlog' : 'done' } }).catch((e: Error) => setError(e.message));

  return (
    <section className="list-screen">
      <NewTask agents={agents ?? []} onError={setError} />
      <div className="filters">
        {(['all', 'me', 'agents'] as const).map((w) => (
          <button key={w} className={`chip ${who === w ? 'active' : ''}`} onClick={() => setWho(w)}>
            {{ all: 'all', me: 'mine', agents: 'agents' }[w]}
          </button>
        ))}
        <select value={status} onChange={(e) => setStatus(e.target.value as TaskStatus | '')}>
          <option value="">any status</option>
          {Object.entries(STATUS_RU).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
      </div>
      {error && <p className="error">{error}</p>}
      <ul className="list">
        {shown.map((t) => (
          <li key={t.id} className={`card task status-${t.status}`}>
            {t.assignee === 'me' ? <input type="checkbox" checked={t.status === 'done'} onChange={() => void toggle(t)} aria-label="done" /> : <span className="muted small">{name(t.assignee)}</span>}
            <div className="grow">
              <div className="ellipsis">{t.title}</div>
              <div className="muted small ellipsis">
                {STATUS_RU[t.status]}
                {t.currentEngine && ` · ${ENGINE_LABEL[t.currentEngine]}`}
                {t.target && ` · ${t.target.machineId}: ${t.target.repoPath}`}
              </div>
              {t.blockedReason && <div className="small wait-reason">Waiting: {t.blockedReason}</div>}
            </div>
            {t.assignee !== 'me' && t.target && (
              <button className="small" onClick={() => void run(t)}>
                Run
              </button>
            )}
          </li>
        ))}
        {tasks && !shown.length && <Empty agent="lead" clip="wash">No tasks yet.</Empty>}
      </ul>
    </section>
  );
}

function NewTask({ agents, onError }: { agents: AgentView[]; onError: (e: string | null) => void }) {
  const { data: machines } = useApi<Machine[]>('/machines');
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [details, setDetails] = useState('');
  const [assignee, setAssignee] = useState('me');
  const [target, setTarget] = useState(''); // "<machineId>\n<root>"
  const online = machines?.filter((m) => m.online) ?? [];

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const [machineId, repoPath] = target.split('\n');
    try {
      await api('/tasks', {
        method: 'POST',
        body: { title, details, assignee, ...(assignee !== 'me' && machineId && repoPath && { target: { machineId, repoPath } }) },
      });
      setTitle('');
      setDetails('');
      setOpen(false);
      onError(null);
    } catch (err) {
      onError((err as Error).message);
    }
  };

  if (!open)
    return (
      <button className="new" onClick={() => setOpen(true)}>
        + New task
      </button>
    );
  return (
    <form className="card form" onSubmit={submit}>
      <input required placeholder="Title" value={title} onChange={(e) => setTitle(e.target.value)} autoFocus />
      <textarea placeholder="Details" rows={3} value={details} onChange={(e) => setDetails(e.target.value)} />
      <select value={assignee} onChange={(e) => setAssignee(e.target.value)}>
        <option value="me">Me</option>
        {agents.map((a) => (
          <option key={a.id} value={a.id}>
            {agentLabel(a.id)} — {a.role}
          </option>
        ))}
      </select>
      {assignee !== 'me' && (
        <select value={target} onChange={(e) => setTarget(e.target.value)}>
          <option value="">no repository (answer in chat)</option>
          {online.flatMap((m) =>
            m.roots.map((r) => (
              <option key={`${m.id}${r}`} value={`${m.id}\n${r}`}>
                {m.id}: {r}
              </option>
            )),
          )}
        </select>
      )}
      <div className="row">
        <button type="submit">Create</button>
        <button type="button" className="link" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
    </form>
  );
}

// ---------------- Запуск ----------------

type JobWithEvents = JobT & { events: FeedItem[] };
const JOB_STATUS_RU: Record<string, string> = { queued: 'queued', running: 'running', done: 'done', failed: 'failed', cancelled: 'cancelled', limit: 'limit', waiting_approval: 'waiting for you' };
const time = (iso: string) => new Date(iso).toLocaleTimeString('en-GB');
/** В ленте цвет только у того, что требует внимания: ждёт тебя, ошибка, готово. */
const EVENT_TONE: Partial<Record<AgentEvent['type'], string>> = { needs_approval: 'wait', waiting_for_user: 'wait', error: 'bad', done: 'ok', limit_reached: 'sleep' };
/** Текст строки без повтора слова действия: «Thinking», а не «Thinking thinking»; «Limit until 14:05», а не «Limit limit until 14:05». */
const feedText = (e: AgentEvent) => {
  if (e.type === 'limit_reached') return e.resetAt ? `until ${hhmm(e.resetAt)}` : '';
  if (e.type === 'limit_warning') return e.resetAt ? `resets at ${hhmm(e.resetAt)}` : '';
  const t = eventText(e);
  return t.toLowerCase() === EVENT_VERB[e.type].toLowerCase() ? '' : t;
};
/** Путь и команда — код, моноширинным. */
const CODE_EVENTS = new Set<AgentEvent['type']>(['reading', 'editing', 'running']);

/** Строка ленты запуска; clean — обработка текста на экране сессии. */
export function FeedRow({ item, clean }: { item: FeedItem; clean?: (text: string) => string }) {
  const { type } = item.event;
  const text = feedText(item.event);
  return (
    <li className={`ev ev-${type} tone-${EVENT_TONE[type] ?? 'idle'}`}>
      <span className="ev-time">{time(item.at)}</span>
      <span className="ev-verb">{EVENT_VERB[type]}</span>
      <span className={`text${CODE_EVENTS.has(type) ? ' code' : ''}`}>{clean ? clean(text) : text}</span>
    </li>
  );
}

export function Job({ id }: { id: string }) {
  const { data: job, setData, error } = useApi<JobWithEvents>(`/jobs/${id}`);
  const { data: task } = useApi<Task>(job ? `/tasks/${job.taskId}` : null);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [pushState, setPushState] = useState<string | null>(null);
  const { data: calls, reload: reloadCalls } = useApi<ToolCall[]>(`/jobs/${id}/tool-calls`);
  useLive((d) => {
    if ((d.type === 'job.event' && d.data.jobId === id) || (d.type === 'job.updated' && d.data.id === id)) reloadCalls();
    if (d.type === 'job.event' && d.data.jobId === id) setData((j) => j && { ...j, events: [...addEvents(j.events, [d.data])] });
    if (d.type === 'job.updated' && d.data.id === id) setData((j) => j && { ...j, ...d.data });
  });
  const scroll = useStickToBottom<HTMLOListElement>(job?.events.length);
  if (error) return <p className="error">{error}</p>;
  if (!job) return null;

  const active = job.status === 'queued' || job.status === 'running';
  const other = job.engine === 'claude' ? 'Codex' : 'Claude';
  return (
    <section className="job">
      <header className="job-head">
        <div className="grow">
          <h1 className="ellipsis">{task?.title ?? (job.taskId.startsWith('chat-') ? 'Chat reply' : 'Run')}</h1>
          <div className="row muted small">
            <span className={`badge status-${job.status}`}>{JOB_STATUS_RU[job.status] ?? job.status}</span>
            <EngineBadge engine={job.engine} />
            <span>{job.machineId}</span>
            {task?.target && <code>{task.branch ?? `kityz/${job.id}`}</code>}
          </div>
        </div>
        <div className="row nowrap">
          {active && job.engine && (
            <button className="small secondary" title="Stop and continue on the other engine from the same handoff" onClick={() => api(`/jobs/${id}/switch`, { method: 'POST', body: { engine: job.engine === 'claude' ? 'codex' : 'claude' } }).catch((e: Error) => setCancelError(e.message))}>
              Continue on {other}
            </button>
          )}
          {active && (
            <button className="small danger" onClick={() => api(`/jobs/${id}/cancel`, { method: 'POST' }).catch((e: Error) => setCancelError(e.message))}>
              Cancel
            </button>
          )}
        </div>
      </header>
      {cancelError && <p className="error">{cancelError}</p>}
      {task?.target && (
        <div className="card job-details">
          <TaskChain taskId={task.id} current={job.id} />
          {job.status === 'done' && /Committed [0-9a-f]+/.test(job.summary ?? '') && (
            <div className="row">
              <button
                className="small"
                disabled={pushState === 'sent'}
                onClick={() =>
                  api(`/jobs/${id}/push`, { method: 'POST' })
                    .then(() => setPushState('sent'))
                    .catch((e: Error) => setPushState(e.message))
                }
              >
                Push branch
              </button>
              {pushState && <span className="muted small">{pushState === 'sent' ? 'the result arrives in the agent chat and as a notification' : pushState}</span>}
            </div>
          )}
          {job.status === 'done' && <BinaryFiles files={job.binaries} />}
        </div>
      )}
      <ol className="feed panel" ref={scroll.ref} onScroll={scroll.onScroll} aria-label="What the agent did">
        {job.events.map((e) => (
          <FeedRow key={e.seq} item={e} />
        ))}
        {!job.events.length && <li className="muted">Waiting for the first events…</li>}
      </ol>
      {!!calls?.length && (
        <details className="card">
          <summary className="small">
            Team tools: {calls.length}
            {calls.some((c) => c.result === 'denied') && <span className="error"> · denied {calls.filter((c) => c.result === 'denied').length}</span>}
          </summary>
          <ul className="list small">
            {calls.map((c) => (
              <li key={c.id} className={c.result === 'denied' ? 'error' : ''}>
                <span className="muted">{time(c.at)}</span> <code>{c.tool}</code> {c.input}
                {c.reason && <div>Denied: {c.reason}</div>}
              </li>
            ))}
          </ul>
        </details>
      )}
      {!active && (job.summary || job.error) && <div className={`card ${job.error ? 'error' : ''} pre`}>{job.error ?? job.summary}</div>}
    </section>
  );
}

/** Цепочка запусков задачи (движок каждого, продолжения после лимита) и последний собранный handoff. */
function TaskChain({ taskId, current }: { taskId: string; current: string }) {
  const { data: jobs, reload } = useApi<JobT[]>(`/tasks/${taskId}/jobs`);
  const { data: handoff, reload: reloadHandoff } = useApi<{ version: number; text: string | null }>(`/tasks/${taskId}/handoff`);
  useLive((d) => {
    if (d.type === 'job.updated' && d.data.taskId === taskId) {
      reload();
      reloadHandoff();
    }
  });
  if (!jobs || jobs.length < 2) return handoff?.text ? <HandoffView h={handoff} /> : null;
  return (
    <>
      <div className="row small chain">
        {jobs.map((j, i) => (
          <span key={j.id}>
            {i > 0 && <span className="muted">{j.kind === 'continuation' ? ' ⇄ ' : j.kind === 'answer' ? ' ↩ ' : ' · '}</span>}
            <a href={`#/jobs/${j.id}`} className={j.id === current ? 'current' : ''}>
              {j.engine ? ENGINE_LABEL[j.engine] : ''} {JOB_STATUS_RU[j.status] ?? j.status}
            </a>
          </span>
        ))}
      </div>
      {handoff?.text && <HandoffView h={handoff} />}
    </>
  );
}

const HandoffView = ({ h }: { h: { version: number; text: string | null } }) => (
  <details className="small">
    <summary>Handoff{h.version ? ` v${h.version}` : ' (runner facts only)'}</summary>
    <pre className="pre handoff">{h.text}</pre>
  </details>
);

interface ToolCall {
  id: number;
  tool: string;
  input: string;
  result: 'allowed' | 'denied';
  reason: string | null;
  at: string;
}

interface Memory {
  id: string;
  text: string;
  type: string;
  tags: string[];
  createdAt: string;
}

/** Память агента: я вижу всё и могу удалить любой факт. */
function MemoryPanel({ agent }: { agent: string }) {
  const [q, setQ] = useState('');
  const { data, setData, error } = useApi<Memory[]>(`/memory?scope=${agent}${q ? `&q=${encodeURIComponent(q)}` : ''}`);
  const remove = (m: Memory) =>
    api(`/memory/${m.id}/forget`, { method: 'POST' }).then(() => setData((list) => list && list.filter((x) => x.id !== m.id)));
  return (
    <div className="card memory">
      <div className="row">
        <input className="grow" type="search" placeholder="Search memory" value={q} onChange={(e) => setQ(e.target.value)} />
        <a className="small" href={`#/system/memory/${agent}`}>
          All memory →
        </a>
      </div>
      {error && <p className="error small">{error}</p>}
      <ul className="list small">
        {data?.map((m) => (
          <li key={m.id} className="row">
            <span className="grow">
              <span className="muted">[{m.type}]</span> {m.text}
              {m.tags.length > 0 && <span className="muted"> {m.tags.map((t) => `#${t}`).join(' ')}</span>}
            </span>
            <button className="small danger" onClick={() => void remove(m)}>
              Forget
            </button>
          </li>
        ))}
        {data?.length === 0 && <li className="muted">{q ? 'Nothing found.' : 'Nothing remembered yet.'}</li>}
      </ul>
    </div>
  );
}

/** Бинарные файлы, которые ветка добавила (guard импорта 4.6), — видны до нажатия Push: пересжатую копию фото замечу заранее. */
export function BinaryFiles({ files }: { files: JobT['binaries'] | undefined }) {
  if (!files?.length) return null;
  return (
    <details className="binaries small">
      <summary>
        {files.length === 1 ? '1 binary file' : `${files.length} binary files`} in this branch
      </summary>
      <ul>
        {files.map((f) => (
          <li key={f.path}>
            <code>{f.path}</code> <span className="muted">{f.size >= 1024 * 1024 ? `${(f.size / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(f.size / 1024))} KB`}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}
