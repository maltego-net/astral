// Боковая панель десктопа: разделы под номерами и агенты с сущностями; сворачивается кнопкой или Ctrl+B.
// На телефоне её нет — там нижняя пилюля .tabs; в режиме Chat панель сессий открывается поверх экрана.
import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
import { api, upsert, useApi, useLive, type AgentView, type Session, type SessionGroup } from './api.ts';
import { toast } from './cats/attach.ts';
import { AgentMark } from './entities/AgentMark.tsx';
import { agentLabel } from './entities/agents.ts';
import { RowMenu, menuAt } from './menu.tsx';
import { useChatSummary } from './chatSummary.ts';
import { groupSessions, readCollapsed, searchRows, visibleUngrouped, writeCollapsed, writeMode, UNGROUPED, type Mode, type SessionHit, type SessionSection } from './sessionList.ts';

const KEY = 'kityz.side';
const subs = new Set<() => void>();
const notify = () => subs.forEach((f) => f());
const subscribe = (f: () => void) => (subs.add(f), () => void subs.delete(f));
const read = () => {
  try {
    return localStorage.getItem(KEY) !== 'closed';
  } catch {
    return true;
  }
};
let drawer = false;
export function toggleSide() {
  if (matchMedia('(max-width: 1023px)').matches) {
    drawer = !drawer;
    return notify();
  }
  try {
    localStorage.setItem(KEY, read() ? 'closed' : 'open');
  } catch {}
  notify();
}
const closeDrawer = () => {
  drawer = false;
  notify();
};
export const useSideOpen = () => useSyncExternalStore(subscribe, read);
export const useDrawerOpen = () => useSyncExternalStore(subscribe, () => drawer);

/** Ctrl+B / ⌘B — свернуть или открыть панель (вне полей ввода). */
export function useSideHotkey() {
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b' && !(e.target as HTMLElement).closest('input, textarea, select')) {
        e.preventDefault();
        toggleSide();
      }
    };
    addEventListener('keydown', on);
    return () => removeEventListener('keydown', on);
  }, []);
}

export const PanelIcon = () => (
  <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
    <rect x="3" y="4" width="18" height="16" rx="3" />
    <path d="M9 4v16" />
  </svg>
);

const Chevron = () => (
  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m6 9 6 6 6-6" />
  </svg>
);

const MoreIcon = () => (
  <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
    <circle cx="5" cy="12" r="1.7" />
    <circle cx="12" cy="12" r="1.7" />
    <circle cx="19" cy="12" r="1.7" />
  </svg>
);

/** Режим следует за открытым экраном; нажатие запоминает выбор для следующего открытия приложения (R3). */
export function ModeSwitch({ mode }: { mode: Mode }) {
  return (
    <nav className="mode-switch" aria-label="Mode">
      {([['chat', 'Chat', '#/s'], ['agents', 'Agents', '#/home']] as const).map(([m, label, href]) => (
        <a key={m} href={href} className={m === mode ? 'on' : ''} aria-current={m === mode ? 'page' : undefined} onClick={(e) => (m === mode ? e.preventDefault() : writeMode(m))}>
          {label}
        </a>
      ))}
    </nav>
  );
}

const run = (p: Promise<unknown>) => void p.catch((e: Error) => toast(e.message));
const patchSession = (id: string, body: { title?: string; groupId?: string | null }) => api(`/sessions/${id}`, { method: 'PATCH', body });
const patchGroup = (id: string, body: { name: string } | { move: -1 | 1 }) => api(`/groups/${id}`, { method: 'PATCH', body });
const createGroup = (name: string) => api<SessionGroup>('/groups', { method: 'POST', body: { name } });

/** Название на месте: Enter или уход с поля сохраняют, Esc отменяет; null — без изменений. */
function NameField({ value = '', label, max, onDone }: { value?: string; label: string; max: number; onDone: (name: string | null) => void }) {
  const [text, setText] = useState(value);
  const finished = useRef(false);
  const finish = (name: string | null) => {
    if (finished.current) return;
    finished.current = true;
    onDone(name);
  };
  const save = () => finish(text.trim() && text.trim() !== value ? text.trim() : null);
  return (
    <form className="sess-name" onSubmit={(e) => (e.preventDefault(), save())}>
      <input
        value={text}
        aria-label={label}
        placeholder={label}
        maxLength={max}
        autoFocus
        onChange={(e) => setText(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => {
          if (e.key !== 'Escape') return;
          e.preventDefault();
          e.stopPropagation();
          finish(null);
        }}
      />
    </form>
  );
}

function MoreButton({ label, onOpen }: { label: string; onOpen: (at: CSSProperties) => void }) {
  return (
    <button className="icon-btn sess-more" aria-label={label} aria-haspopup="menu" onClick={(e) => onOpen(menuAt(e.currentTarget))}>
      <MoreIcon />
    </button>
  );
}

function SessionMenu({ session, groups, at, onClose, onRename }: { session: Session; groups: readonly SessionGroup[]; at: CSSProperties; onClose: () => void; onRename: () => void }) {
  const [moving, setMoving] = useState(false);
  const [naming, setNaming] = useState(false);
  const moveTo = (groupId: string | null) => (onClose(), run(patchSession(session.id, { groupId })));
  const moveToNew = (name: string | null) => {
    onClose();
    if (name) run(createGroup(name).then((g) => patchSession(session.id, { groupId: g.id })));
  };
  const remove = () => {
    onClose();
    if (confirm(`Delete "${session.title}"? This cannot be undone.`)) run(api(`/sessions/${session.id}`, { method: 'DELETE' }));
  };
  return (
    <RowMenu at={at} label={`Session ${session.title}`} onClose={onClose}>
      {moving ? (
        <>
          {groups.filter((g) => g.id !== session.groupId).map((g) => (
            <button key={g.id} role="menuitem" className="ellipsis" onClick={() => moveTo(g.id)}>
              {g.name}
            </button>
          ))}
          {session.groupId && (
            <button role="menuitem" onClick={() => moveTo(null)}>
              Ungrouped
            </button>
          )}
          {naming ? (
            <NameField label="New group" max={80} onDone={moveToNew} />
          ) : (
            <button role="menuitem" onClick={() => setNaming(true)}>
              New group
            </button>
          )}
        </>
      ) : (
        <>
          <button role="menuitem" onClick={() => (onClose(), onRename())}>
            Rename
          </button>
          <button role="menuitem" onClick={() => setMoving(true)}>
            Move to group
          </button>
          <button role="menuitem" className="danger-item" onClick={remove}>
            Delete
          </button>
        </>
      )}
    </RowMenu>
  );
}

function SessionRow({ hit, active, groups }: { hit: SessionHit; active: string | undefined; groups: readonly SessionGroup[] }) {
  const { session, snippet } = hit;
  const [menu, setMenu] = useState<CSSProperties | null>(null);
  const [renaming, setRenaming] = useState(false);
  if (renaming) {
    return (
      <li>
        <NameField
          value={session.title}
          label="Session name"
          max={200}
          onDone={(title) => {
            setRenaming(false);
            if (title) run(patchSession(session.id, { title }));
          }}
        />
      </li>
    );
  }
  return (
    <li className="sess-row">
      <a href={`#/s/${session.id}`} className={session.id === active ? 'active' : ''} aria-current={session.id === active ? 'page' : undefined}>
        <span className="ellipsis">{session.title}</span>
        {snippet && <span className="ellipsis sess-snippet">{snippet}</span>}
      </a>
      <MoreButton label={`More for ${session.title}`} onOpen={setMenu} />
      {menu && <SessionMenu session={session} groups={groups} at={menu} onClose={() => setMenu(null)} onRename={() => setRenaming(true)} />}
    </li>
  );
}

function GroupMenu({ group, first, last, at, onClose, onRename }: { group: SessionGroup; first: boolean; last: boolean; at: CSSProperties; onClose: () => void; onRename: () => void }) {
  const move = (dir: -1 | 1) => (onClose(), run(patchGroup(group.id, { move: dir })));
  return (
    <RowMenu at={at} label={`Group ${group.name}`} onClose={onClose}>
      <button role="menuitem" onClick={() => (onClose(), onRename())}>
        Rename
      </button>
      <button role="menuitem" disabled={first} onClick={() => move(-1)}>
        Move up
      </button>
      <button role="menuitem" disabled={last} onClick={() => move(1)}>
        Move down
      </button>
      <button role="menuitem" className="danger-item" onClick={() => (onClose(), run(api(`/groups/${group.id}`, { method: 'DELETE' })))}>
        Delete
      </button>
    </RowMenu>
  );
}

function SectionView({ section, collapsed, toggle, first, last, children }: { section: SessionSection; collapsed: boolean; toggle: () => void; first: boolean; last: boolean; children: ReactNode }) {
  const { group } = section;
  const [menu, setMenu] = useState<CSSProperties | null>(null);
  const [renaming, setRenaming] = useState(false);
  const name = group?.name ?? 'Ungrouped';
  return (
    <section>
      {renaming && group ? (
        <NameField
          value={group.name}
          label="Group name"
          max={80}
          onDone={(next) => {
            setRenaming(false);
            if (next) run(patchGroup(group.id, { name: next }));
          }}
        />
      ) : (
        <div className="sess-head">
          <button className="sess-toggle" aria-expanded={!collapsed} onClick={toggle}>
            <Chevron />
            <span className="ellipsis">{name}</span>
          </button>
          {group && <MoreButton label={`More for ${group.name}`} onOpen={setMenu} />}
        </div>
      )}
      {group && menu && <GroupMenu group={group} first={first} last={last} at={menu} onClose={() => setMenu(null)} onRename={() => setRenaming(true)} />}
      {!collapsed && children}
    </section>
  );
}

/** Боковая панель режима Chat: как в Claude desktop — New session, Search, группы, Ungrouped, View all. */
export function SessionNav({ active }: { active: string | undefined }) {
  const { data, setData } = useApi<{ sessions: Session[]; groups: SessionGroup[] }>('/sessions');
  useLive((d) => {
    if (d.type === 'session.updated') setData((v) => v && { ...v, sessions: upsert(v.sessions, d.data)! });
    if (d.type === 'groups.updated') setData((v) => v && { ...v, groups: d.data });
    if (d.type === 'session.deleted') {
      setData((v) => v && { ...v, sessions: v.sessions.filter((s) => s.id !== d.data.id) });
      if (d.data.id === active) location.hash = '#/s';
    }
  });
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [all, setAll] = useState(false);
  const [adding, setAdding] = useState(false);
  const [q, setQ] = useState('');
  const [needle, setNeedle] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setNeedle(q.trim()), 200);
    return () => clearTimeout(t);
  }, [q]);
  const hits = useApi<SessionHit[]>(needle ? `/sessions/search?q=${encodeURIComponent(needle)}` : null).data;

  const toggle = (id: string) => {
    const next = new Set(collapsed);
    if (!next.delete(id)) next.add(id);
    writeCollapsed(next);
    setCollapsed(next);
  };
  const sessions = data?.sessions ?? [];
  const groups = data?.groups ?? [];
  const sections = groupSessions(sessions, groups);
  const ungrouped = sections.at(-1)!;
  const named = sections.slice(0, -1);
  const shown = visibleUngrouped(ungrouped.sessions, all);
  const rows = (list: Session[]) => (
    <ul className="sess-list">
      {list.map((session) => (
        <SessionRow key={session.id} hit={{ session, snippet: null }} active={active} groups={groups} />
      ))}
    </ul>
  );
  const results = q.trim() ? searchRows(sessions, q, needle ? hits : null) : null;
  return (
    <aside className="side" aria-label="Sessions" onClick={(e) => (e.target as HTMLElement).closest('a') && closeDrawer()}>
      <div className="side-head">
        <span className="brand">Astral</span>
        <button className="icon-btn" onClick={toggleSide} aria-label="Collapse sidebar" title="Collapse sidebar (Ctrl+B)">
          <PanelIcon />
        </button>
      </div>
      <ModeSwitch mode="chat" />
      <div className="sess-top">
        <a className="button-like sess-new" href="#/s">
          New session
        </a>
        <input type="search" placeholder="Search" aria-label="Search sessions" maxLength={200} value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <div className="sess-scroll">
        {results ? (
          results.length ? (
            <ul className="sess-list">
              {results.map((hit) => (
                <SessionRow key={hit.session.id} hit={hit} active={active} groups={groups} />
              ))}
            </ul>
          ) : (
            <p className="muted small sess-none">No sessions found</p>
          )
        ) : (
          <>
            {named.map((section, i) => (
              <SectionView key={section.id} section={section} collapsed={collapsed.has(section.id)} toggle={() => toggle(section.id)} first={i === 0} last={i === named.length - 1}>
                {rows(section.sessions)}
              </SectionView>
            ))}
            {adding ? (
              <NameField
                label="New group"
                max={80}
                onDone={(name) => {
                  setAdding(false);
                  if (name) run(createGroup(name));
                }}
              />
            ) : (
              <button className="sess-action" onClick={() => setAdding(true)}>
                New group
              </button>
            )}
            <SectionView section={ungrouped} collapsed={collapsed.has(UNGROUPED)} toggle={() => toggle(UNGROUPED)} first last>
              {rows(shown)}
              {shown.length < ungrouped.sessions.length && (
                <button className="sess-action" onClick={() => setAll(true)}>
                  View all
                </button>
              )}
            </SectionView>
          </>
        )}
      </div>
    </aside>
  );
}

function NavLabel({ label }: { index: number; label: string }) {
  return <span className="grow side-item">{label}</span>;
}

export function SideNav({ tabs, tab, screen, id, chat, waiting, today }: { tabs: readonly (readonly [string, string, readonly string[]])[]; tab: number; screen: string; id: string | undefined; chat: string | null; waiting: number; today: number }) {
  const { data: agents, setData } = useApi<AgentView[]>('/agents');
  const summary = useChatSummary();
  // чаты по темам свёрнуты: раскрыт агент, чей чат открыт, и те, что я раскрыл сам (запоминается в этом браузере)
  const [opened, setOpened] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem('astral.sideTopics') ?? '[]') as string[];
    } catch {
      return [];
    }
  });
  const toggle = (agent: string) =>
    setOpened((list) => {
      const next = list.includes(agent) ? list.filter((x) => x !== agent) : [...list, agent];
      try {
        localStorage.setItem('astral.sideTopics', JSON.stringify(next));
      } catch {}
      return next;
    });
  const count = (n: number | undefined) => (n ? <span className="side-count" aria-label={`${n} unread`}>{n > 99 ? '99+' : n}</span> : null);
  useLive((d) => d.type === 'agent.updated' && setData((list) => upsert(list, d.data)));
  return (
    <aside className="side" aria-label="Navigation">
      <div className="side-head">
        <span className="brand">Astral</span>
        <button className="icon-btn" onClick={toggleSide} aria-label="Collapse sidebar" title="Collapse sidebar (Ctrl+B)">
          <PanelIcon />
        </button>
      </div>
      <ModeSwitch mode="agents" />
      <nav className="side-nav">
        {tabs.map(([key, label], i) => (
          <a key={key} href={`#/${key}`} className={i === tab && screen !== 'chat' ? 'active' : ''} aria-current={i === tab && screen !== 'chat' ? 'page' : undefined}>
            <NavLabel index={i} label={label} />
            {key === 'approvals' && waiting > 0 && <span className="side-count">{waiting}</span>}
            {key === 'reminders' && today > 0 && <span className="side-count quiet">{today}</span>}
          </a>
        ))}
      </nav>
      <div className="side-label">Chats</div>
      <ul className="side-chats">
        {agents?.map((a) => {
          const s = summary?.find((x) => x.agent === a.id);
          const here = screen === 'chat' && id === a.id;
          const open = !!s?.chats.length && (here || opened.includes(a.id));
          // свёрнуто — на агенте сумма по всем его чатам, раскрыто — только общий чат
          const total = (s?.unread ?? 0) + (open ? 0 : (s?.chats.reduce((n, c) => n + c.unread, 0) ?? 0));
          return (
            <li key={a.id} className={s?.chats.length ? 'side-has-topics' : undefined}>
              {!!s?.chats.length && (
                <button
                  type="button"
                  className={`side-topics-toggle${open ? ' open' : ''}`}
                  aria-expanded={open}
                  aria-label={`${open ? 'Hide' : 'Show'} ${agentLabel(a.id)} chats (${s.chats.length})`}
                  title={`${s.chats.length} chat${s.chats.length > 1 ? 's' : ''}`}
                  disabled={here}
                  onClick={() => toggle(a.id)}
                >
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="m9 6 6 6-6 6" />
                  </svg>
                </button>
              )}
              <a href={`#/chat/${a.id}`} className={here && !chat ? 'active' : ''}>
                <span className="side-cat">
                  <AgentMark agent={a.id} size={28} />
                </span>
                <span className="side-chat-text">
                  <span className="ellipsis">{agentLabel(a.id)}</span>
                  <span className="muted small ellipsis">{a.wait?.text ?? (a.state === 'working' ? (a.taskTitle ?? 'working') : 'free')}</span>
                </span>
                {count(total)}
              </a>
              {/* чаты агента по темам — прямо под ним, когда раскрыто */}
              {open && (
                <ul className="side-topics" aria-label={`${agentLabel(a.id)} chats`}>
                  {s!.chats.map((c) => (
                    <li key={c.id}>
                      <a href={`#/chat/${a.id}/${c.id}`} className={screen === 'chat' && id === a.id && chat === c.id ? 'active' : ''} aria-current={screen === 'chat' && id === a.id && chat === c.id ? 'page' : undefined}>
                        <span className="grow ellipsis">{c.name}</span>
                        {count(c.unread)}
                      </a>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          );
        })}
        <li>
          <a href="#/chat/team" className={screen === 'chat' && id === 'team' ? 'active' : ''}>
            <span className="side-cat side-hash" aria-hidden="true">#</span>
            <span className="side-chat-text">
              <span className="ellipsis">Team channel</span>
              <span className="muted small ellipsis">everyone, agents to agents</span>
            </span>
          </a>
        </li>
      </ul>
    </aside>
  );
}
