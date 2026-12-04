import { Component, Suspense, lazy, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type UIEvent } from 'react';
import { setToken, startLive, useApi, useConnected, useLive, useToken, upsert, type Machine } from './api.ts';
import { Chat, ChatPicker, Job, Tasks, Team, TeamChannel } from './screens.tsx';
import { Approvals, usePendingCount } from './approvals.tsx';
import { stopAll, usePaused } from './control.ts';
import { useCatFeed } from './cats/catStore.ts';
import { useSound } from './cats/sound.tsx';
import { Island } from './island/Island.tsx';
import { useInlineComposer } from './island/store.ts';
import { SERVER_DEMO, SERVER_UNISOLATED, watchVersion } from './version.ts';
import { ModeSwitch, PanelIcon, SessionNav, SideNav, toggleSide, useDrawerOpen, useSideHotkey, useSideOpen } from './side.tsx';
import { opensChat, type Mode } from './sessionList.ts';
import { trackSeen } from './seen.ts';

// реже нужные экраны — отдельными чанками: первая загрузка — Crew, чат и Inbox (бюджет JS первой загрузки, 4.7); Home — тоже чанком
const Home = lazy(() => import('./home.tsx').then((m) => ({ default: m.Home })));
const Board = lazy(() => import('./board.tsx').then((m) => ({ default: m.Board })));
const TaskView = lazy(() => import('./board.tsx').then((m) => ({ default: m.TaskView })));
const Limits = lazy(() => import('./limits.tsx').then((m) => ({ default: m.Limits })));
const Today = lazy(() => import('./today.tsx').then((m) => ({ default: m.Today })));
const Calendar = lazy(() => import('./calendar.tsx').then((m) => ({ default: m.Calendar })));
const BriefScreen = lazy(() => import('./brief.tsx').then((m) => ({ default: m.BriefScreen })));
const Money = lazy(() => import('./money.tsx').then((m) => ({ default: m.Money })));
const Learn = lazy(() => import('./learn.tsx').then((m) => ({ default: m.Learn })));
const Notes = lazy(() => import('./notes/notes.tsx').then((m) => ({ default: m.Notes })));
const CommandPalette = lazy(() => import('./command.tsx').then((m) => ({ default: m.CommandPalette })));
const Switcher = lazy(() => import('./notes/notes.tsx').then((m) => ({ default: m.Switcher })));
const Activity = lazy(() => import('./activity.tsx').then((m) => ({ default: m.Activity })));
const MemoryScreen = lazy(() => import('./memory.tsx').then((m) => ({ default: m.MemoryScreen })));
const Robot = lazy(() => import('./robot.tsx').then((m) => ({ default: m.Robot })));
const SkillsScreen = lazy(() => import('./skills.tsx').then((m) => ({ default: m.SkillsScreen })));
const Integrations = lazy(() => import('./integrations.tsx').then((m) => ({ default: m.Integrations })));
const SpritesPreview = lazy(() => import('./cats/preview.tsx').then((m) => ({ default: m.SpritesPreview })));
const SessionScreen = lazy(() => import('./sessions.tsx').then((m) => ({ default: m.SessionScreen })));

/**
 * Маршрут из хэша: `#/jobs/<id>` → ['jobs', '<id>']. Смена экрана — CSS-появление (.screen с key и data-nav).
 * ponytail: View Transitions на iOS Safari оставляли серый снимок поверх страницы — вернуть, когда проверим на iPhone.
 */
function useRoute(): string[] {
  const [hash, setHash] = useState(() => {
    if (opensChat(location.hash)) location.replace('#/s');
    return location.hash;
  });
  useEffect(() => {
    const f = () => setHash(location.hash);
    addEventListener('hashchange', f);
    return () => removeEventListener('hashchange', f);
  }, []);
  return hash.replace(/^#\/?/, '').split('/').filter(Boolean);
}

/** Глубина экрана для перехода: вкладки и их разделы — 0, экран внутри (чат, задача, запуск, заметка, разговор) — 1. */
const FLAT = new Set(['calendar', 'brief', 'money', 's', 'limits']); // id у них — дата или сессия, а не «экран глубже»
// TABS объявлен ниже — список экранов вкладок собирается при первом вызове
let tabScreens: Set<string> | null = null;
const depthOf = (screen: string, id: string | undefined) =>
  FLAT.has(screen) || (!id && ((tabScreens ??= new Set<string>(TABS.flatMap(([key, , screens]) => [key, ...screens]))).has(screen) || screen === 'chat')) ? 0 : 1;

export function App() {
  return <Crash>{useToken() ? <Shell /> : <Login />}</Crash>;
}

/** Ошибка рендера — не пустой экран, а текст ошибки и перезагрузка (на iPhone нет консоли). */
class Crash extends Component<{ children: ReactNode }, { error: Error | null }> {
  override state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  override render() {
    const e = this.state.error;
    if (!e) return this.props.children;
    return (
      <main className="login">
        <h1>Something broke</h1>
        <p className="muted">The screen failed to render. Send this text to Claude Code:</p>
        <pre className="stat">{[location.hash, e.message, ...(e.stack ?? '').split('\n').slice(0, 6)].join('\n')}</pre>
        <button onClick={() => ((location.hash = '#/home'), location.reload())}>Reload</button>
      </main>
    );
  }
}

function Login() {
  const [value, setValue] = useState('');
  return (
    <main className="login">
      <h1>Astral</h1>
      <p className="muted">Paste the app token (APP_TOKEN from .env). It stays in this browser only.</p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (value.trim()) setToken(value.trim());
        }}
      >
        <input type="password" autoComplete="off" placeholder="APP_TOKEN" value={value} onChange={(e) => setValue(e.target.value)} autoFocus />
        <button type="submit">Sign in</button>
      </form>
    </main>
  );
}

/** Бейдж вкладки Life: просроченные + сегодняшние невыполненные (5.2). */
function useTodayCount(): number {
  const { data, reload } = useApi<{ overdue: unknown[]; todayItems: unknown[] }>('/todos?days=0');
  useLive((d) => (d.type === 'todo.updated' || d.type === 'reminder.updated') && reload());
  return data ? data.overdue.length + data.todayItems.length : 0;
}

/** Часы: часы и минуты; перерисовка раз в минуту, ровно на её границе. */
function Clock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    let t: ReturnType<typeof setTimeout>;
    const next = () => (t = setTimeout(() => (setNow(new Date()), next()), 60_000 - (Date.now() % 60_000)));
    next();
    return () => clearTimeout(t);
  }, []);
  return <time className="hud-clock">{now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}</time>;
}

function StatusBar({ sideOpen, mode }: { sideOpen: boolean; mode: Mode }) {
  const connected = useConnected();
  const { data: machines, setData } = useApi<Machine[]>('/machines');
  useLive((d) => d.type === 'machine.updated' && setData((list) => upsert(list, d.data)));
  const online = machines?.filter((m) => m.online) ?? [];
  const paused = usePaused();
  const head = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = head.current;
    const app = el?.parentElement;
    if (!el || !app) return;
    const ro = new ResizeObserver(() => app.style.setProperty('--status-h', `${el.offsetHeight}px`));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <header className="status" ref={head}>
      {!sideOpen && (
        <button className="icon-btn side-open" onClick={toggleSide} aria-label="Open sidebar" title="Open sidebar (Ctrl+B)">
          <PanelIcon />
        </button>
      )}
      {mode === 'chat' && (
        <button className="icon-btn side-drawer" onClick={toggleSide} aria-label="Sessions" title="Sessions">
          <PanelIcon />
        </button>
      )}
      <ModeSwitch mode={mode} />
      <span className={`dot status-dot ${connected ? 'ok' : 'bad'}`} role="img" aria-label={connected ? 'connected' : 'offline'} />
      <span className="muted grow ellipsis">{connected ? (online.length ? `${online.map((m) => m.id).join(', ')} · online` : 'no machines online') : 'offline · reconnecting'}</span>
      {paused && (
        <a href="#/system" className="badge status-paused">
          paused
        </a>
      )}
      <button className="cmd-btn" onClick={() => openPalette()} title="Go to, chat, or give a task (Ctrl+K)">
        Search or command <kbd>Ctrl K</kbd>
      </button>
      <Clock />
      <button className="stop" onClick={() => void stopAll()} title="Cancel running jobs and pause the queue">
        Stop all
      </button>
    </header>
  );
}

/** Вкладки и экраны, которые к ним относятся (экран без вкладки подсвечивает свою). */
const TABS = [
  ['home', 'Home', ['home']],
  ['team', 'Crew', ['team', 'chat', 'jobs']],
  ['board', 'Board', ['board', 'tasks', 'task']],
  ['approvals', 'Inbox', ['approvals']],
  ['reminders', 'Life', ['reminders', 'calendar', 'notes', 'learn', 'brief', 'money']],
  ['system', 'System', ['system', 'limits']],
] as const;

/** Иконки нижней панели (телефон): линия 1.8, активная вкладка чуть заливается своим цветом. Crew — капля. */
const TAB_ICON: Record<string, ReactNode> = {
  home: <path d="M4 11 12 4.5l8 6.5v7.5a1.5 1.5 0 0 1-1.5 1.5H15v-6H9v6H5.5A1.5 1.5 0 0 1 4 18.5z" />,
  team: (
    <>
      <path d="M12 5c4.4 0 7 3.3 7 7.4 0 3.7-2.6 6.6-7 6.6s-7-2.9-7-6.6C5 8.3 7.6 5 12 5z" />
      <circle cx="9.8" cy="11.8" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="14.2" cy="11.8" r="1.1" fill="currentColor" stroke="none" />
    </>
  ),
  board: <path d="M5.5 5h3.5v14H5.5zM10.25 5h3.5v10h-3.5zM15 5h3.5v6.5H15z" />,
  approvals: <path d="M4 13.5 6.6 6h10.8L20 13.5V18a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18zM4 13.5h4.6l1.1 2.2h4.6l1.1-2.2H20" />,
  reminders: <path d="M12 20v-7.5M12 12.5C12 8.4 14.6 5.5 19 5.5c0 4.1-2.8 7-7 7zM12 14.5c0-3.3-2.3-5.6-6-5.6 0 3.3 2.4 5.6 6 5.6z" />,
  system: (
    <>
      <path d="M4.5 8h8.5M18 8h1.5M4.5 16H7M12 16h7.5" />
      <circle cx="15.5" cy="8" r="2.2" />
      <circle cx="9.5" cy="16" r="2.2" />
    </>
  ),
};

/** ⌘K / Ctrl+K — командная строка; ⌘O / Ctrl+O — быстрый переход к заметке (5.4). Чанки грузятся по первому нажатию. */
let openPalette = () => {};
function useSwitcherHotkey() {
  const [open, setOpen] = useState<'note' | 'cmd' | null>(null);
  useEffect(() => {
    openPalette = () => setOpen('cmd');
    const f = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 'o' || k === 'k') (e.preventDefault(), setOpen(k === 'o' ? 'note' : 'cmd'));
    };
    addEventListener('keydown', f);
    return () => removeEventListener('keydown', f);
  }, []);
  return { open, close: () => setOpen(null), note: () => setOpen('note') };
}

/** Старый адрес → новый (Limits 3.1 → Activity 6.5), без записи в историю. */
function Redirect({ to }: { to: string }) {
  useEffect(() => location.replace(to), [to]);
  return null;
}

function Shell() {
  useInlineComposer();
  useEffect(startLive, []);
  useEffect(watchVersion, []);
  useEffect(trackSeen, []);
  useCatFeed();
  useSound();
  const route = useRoute();
  const [screen = 'home', id] = route;
  const mode: Mode = screen === 's' ? 'chat' : 'agents';
  const sideOpen = useSideOpen();
  const drawerOpen = useDrawerOpen();
  useSideHotkey();
  const waiting = usePendingCount();
  const todayCount = useTodayCount();
  const tab = Math.max(0, TABS.findIndex(([, , screens]) => (screens as readonly string[]).includes(screen)));
  // экран внутри вкладки (чат, запуск, задача, список) — с кнопкой «назад»; без истории — на экран вкладки
  const nested = (!TABS.some(([key]) => key === screen) && screen !== 's' && screen !== 'limits' && screen !== 'calendar' && screen !== 'brief' && screen !== 'money' && screen !== 'learn' && !(screen === 'notes' && !id)) || !!(screen === 'system' && id);
  const switcher = useSwitcherHotkey();
  const back = () => (history.length > 1 ? history.back() : (location.hash = `#/${TABS[tab]![0]}`));
  // переход как в iOS: глубже — новый экран въезжает справа, назад — слева, между вкладками — растворение
  const depth = depthOf(screen, id);
  const prev = useRef({ screen, depth });
  const nav = useMemo(() => (screen === prev.current.screen ? 'none' : depth > prev.current.depth ? 'push' : depth < prev.current.depth ? 'pop' : 'tab'), [screen]);
  useEffect(() => void (prev.current = { screen, depth }), [screen, depth]);
  // шапка стеклянная, когда под ней уже едет содержимое
  const appEl = useRef<HTMLDivElement>(null);
  const onScroll = (e: UIEvent<HTMLElement>) => appEl.current?.toggleAttribute('data-scrolled', e.currentTarget.scrollTop > 2);
  useEffect(() => appEl.current?.removeAttribute('data-scrolled'), [screen]);
  return (
    <>
    <div ref={appEl} className="app" data-side={sideOpen ? 'open' : 'closed'} data-mode={mode} data-drawer={mode === 'chat' && drawerOpen ? 'open' : undefined}>
      {SERVER_DEMO && <div className="demo-banner" role="status">Demo — data is made up</div>}
      {SERVER_UNISOLATED && !SERVER_DEMO && <div className="demo-banner warn" role="alert">Agents run without isolation — npm run setup</div>}
      <Island ambient={false} />
      {mode === 'chat' ? <SessionNav active={id} /> : <SideNav tabs={TABS} tab={tab} screen={screen} id={id} chat={screen === 'chat' ? (route[2] ?? null) : null} waiting={waiting} today={todayCount} />}
      <StatusBar sideOpen={sideOpen} mode={mode} />
      <main className="screen" key={screen} data-nav={nav} onScroll={onScroll}>
        <Suspense fallback={<p className="muted center">Loading…</p>}>
        {nested && (
          <button className="back" onClick={back}>
            ← Back
          </button>
        )}
        {screen === 's' ? (
          <SessionScreen key={id ?? 'new'} id={id} />
        ) : screen === 'chat' && id === 'team' ? (
          <TeamChannel />
        ) : screen === 'chat' && id ? (
          <Chat key={`${id}/${route[2] ?? ''}`} id={id} chat={route[2] ?? null} />
        ) : screen === 'chat' ? (
          <ChatPicker />
        ) : screen === 'tasks' ? (
          <Tasks />
        ) : screen === 'board' ? (
          <Board />
        ) : screen === 'task' && id ? (
          <TaskView key={id} id={id} />
        ) : screen === 'system' && id === 'sprites' ? (
          <SpritesPreview />
        ) : screen === 'system' && id === 'activity' ? (
          <Activity section={route[2]} />
        ) : screen === 'limits' ? (
          <Redirect to="#/system/activity/engines" />
        ) : screen === 'system' && id === 'memory' ? (
          <MemoryScreen scope={route[2]} />
        ) : screen === 'system' && id === 'robot' ? (
          <Robot task={route[2]} />
        ) : screen === 'system' && id === 'skills' ? (
          <SkillsScreen />
        ) : screen === 'system' && id === 'integrations' ? (
          <Integrations />
        ) : screen === 'system' ? (
          <Limits />
        ) : screen === 'reminders' ? (
          <Today />
        ) : screen === 'calendar' ? (
          <Calendar date={id} />
        ) : screen === 'money' ? (
          <Money />
        ) : screen === 'learn' ? (
          <Learn talk={id === 'talk' ? (route[2] ?? null) : null} />
        ) : screen === 'brief' ? (
          <BriefScreen date={id} kind={route[2]} />
        ) : screen === 'notes' ? (
          <Notes id={id} />
        ) : screen === 'approvals' ? (
          <Approvals focus={id} />
        ) : screen === 'jobs' && id ? (
          <Job key={id} id={id} />
        ) : screen === 'team' ? (
          <Team />
        ) : (
          <Home />
        )}
        </Suspense>
      </main>
      {switcher.open && (
        <Suspense fallback={null}>
          {switcher.open === 'note' ? <Switcher onClose={switcher.close} /> : <CommandPalette onClose={switcher.close} onNote={switcher.note} />}
        </Suspense>
      )}
      <nav className="tabs" style={{ '--tab': tab, '--tabs': TABS.length } as CSSProperties}>
        <span className="brand">Astral</span>
        {/* линза едет к активной вкладке; внутренний слой с key перезапускает «сплющивание» на каждом переходе */}
        <i className="pill" aria-hidden="true">
          <b key={tab} />
        </i>
        {TABS.map(([key, label], i) => (
          <a key={key} href={`#/${key}`} className={i === tab ? 'active' : ''} aria-current={i === tab ? 'page' : undefined}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              {TAB_ICON[key]}
            </svg>
            <span>{label}</span>
            {key === 'approvals' && waiting > 0 && <span className="count">{waiting}</span>}
            {key === 'reminders' && todayCount > 0 && <span className="count quiet">{todayCount}</span>}
          </a>
        ))}
      </nav>
    </div>
    </>
  );
}
