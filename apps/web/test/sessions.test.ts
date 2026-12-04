// Боковая панель сессий: группировка, порядок, свёрнутые группы, метка группы, «View all», режим и поиск.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Approval } from '@kityz/core';
import type { Delta, Job, Session, SessionGroup, SessionMessage } from '../src/api.ts';
import type { FeedItem } from '../src/feed.ts';
import { applyDelta, canSend, replayLog, feedEntries, modeNote, plainText, replyOf, type SessionView } from '../src/sessionState.ts';
import { groupSessions, opensChat, readCollapsed, readMode, searchRows, UNGROUPED, visibleUngrouped, writeCollapsed, writeMode } from '../src/sessionList.ts';

const session = (id: string, over: Partial<Session> = {}): Session => ({
  id, taskId: `t-${id}`, title: id, groupId: null, engine: 'claude', model: 'm', effort: 'high', mode: 'ask', machineId: null, repoPath: '',
  createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z', ...over,
});
const group = (id: string, position: number): SessionGroup => ({ id, name: id, position, createdAt: '2026-11-01T00:00:00.000Z' });
const ids = (list: Session[]) => list.map((s) => s.id);

let stored: Record<string, string>;
beforeEach(() => {
  stored = {};
  vi.stubGlobal('localStorage', { getItem: (k: string) => stored[k] ?? null, setItem: (k: string, v: string) => void (stored[k] = v) });
});
afterEach(() => vi.unstubAllGlobals());

describe('groupSessions', () => {
  it('ставит группы по position, а «Без группы» последней', () => {
    const out = groupSessions([session('a')], [group('late', 2), group('early', 1)]);
    expect(out.map((s) => s.id)).toEqual(['early', 'late', UNGROUPED]);
    expect(out.at(-1)!.group).toBeNull();
  });

  it('сортирует сессии внутри группы по updatedAt, новые сверху', () => {
    const [work] = groupSessions(
      [
        session('old', { groupId: 'work', updatedAt: '2026-11-01T10:00:00.000Z' }),
        session('new', { groupId: 'work', updatedAt: '2026-11-03T10:00:00.000Z' }),
        session('mid', { groupId: 'work', updatedAt: '2026-11-02T10:00:00.000Z' }),
      ],
      [group('work', 0)],
    );
    expect(ids(work!.sessions)).toEqual(['new', 'mid', 'old']);
  });

  it('сессия удалённой группы сразу видна в «Без группы»', () => {
    const out = groupSessions([session('orphan', { groupId: 'gone' })], [group('work', 0)]);
    expect(ids(out.at(-1)!.sessions)).toEqual(['orphan']);
  });
});

describe('свёрнутые группы', () => {
  it('читаются из хранилища после записи', () => {
    writeCollapsed(new Set(['g1', 'g2']));
    expect([...readCollapsed()].sort()).toEqual(['g1', 'g2']);
  });

  it.each(['{broken', '{"a":1}', '"abc"', '[1,2]'])('испорченное значение %s даёт пустой набор', (bad) => {
    vi.stubGlobal('localStorage', { getItem: () => bad });
    expect(readCollapsed().size).toBe(0);
  });

  it('недоступное хранилище даёт пустой набор', () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('denied'); } });
    expect(readCollapsed().size).toBe(0);
  });
});

describe('visibleUngrouped', () => {
  const twelve = Array.from({ length: 12 }, (_, i) => session(`s${i}`));
  it('показывает первые 10', () => {
    expect(ids(visibleUngrouped(twelve, false))).toEqual(ids(twelve.slice(0, 10)));
  });
  it('с «View all» показывает все', () => {
    expect(visibleUngrouped(twelve, true)).toHaveLength(12);
  });
});

describe('режим', () => {
  it('запоминается', () => {
    writeMode('chat');
    expect(readMode()).toBe('chat');
  });
  it('неизвестное значение — Agents', () => {
    stored['kityz.mode'] = 'garbage';
    expect(readMode()).toBe('agents');
  });
  it.each(['', '#/', '#/team'])('адрес открытия %s ведёт в запомненный Chat', (hash) => {
    writeMode('chat');
    expect(opensChat(hash)).toBe(true);
  });
  it('ссылка на конкретный экран режим не перебивает', () => {
    writeMode('chat');
    expect(opensChat('#/approvals/1')).toBe(false);
  });
  it('в режиме Agents стартовый адрес остаётся', () => {
    writeMode('agents');
    expect(opensChat('#/team')).toBe(false);
  });
});

describe('searchRows', () => {
  it('сначала совпадения по названию без регистра, затем по тексту без повторов', () => {
    const fix = session('fix', { title: 'Fix Login' });
    const other = session('other', { title: 'Deploy' });
    const inText = session('text', { title: 'Notes' });
    const rows = searchRows([fix, other], ' login', [
      { session: fix, snippet: 'login page' },
      { session: inText, snippet: 'about login' },
    ]);
    expect(rows).toEqual([
      { session: fix, snippet: null },
      { session: inText, snippet: 'about login' },
    ]);
  });
});

const job = (over: Partial<Job> = {}): Job => ({
  id: 'j1', taskId: 't-s', engine: 'claude', machineId: 'm', status: 'running', lane: 'session', wantEngine: null, wait: null, note: null, sessionId: null, summary: null, error: null,
  kind: 'run', prevJobId: null, checkpoint: null, resetAt: null, binaries: null, createdAt: '2026-11-01T10:00:00.000Z', startedAt: null, finishedAt: null, ...over,
});
const approval = (over: Partial<Approval> = {}): Approval => ({
  id: 'a1', jobId: 'j1', agent: 'session', kind: 'permission', text: 'run npm test', details: null, options: null, execute: null, taskId: null, cls: 'gray', category: 'command', reason: null, scope: null,
  status: 'pending', answer: null, createdAt: '2026-11-01T10:00:02.000Z', expiresAt: '2026-11-01T10:10:02.000Z', answeredAt: null, parkedAt: null, detailsHash: 'h', outcome: null, ...over,
});
const message = (id: string, role: 'user' | 'assistant', text: string, jobId: string | null = null): SessionMessage => ({ id, sessionId: 's', role, text, jobId, createdAt: '2026-11-01T10:00:00.000Z' });
const event = (seq: number, e: FeedItem['event']): FeedItem => ({ seq, at: `2026-11-01T10:00:0${seq}.000Z`, event: e });
const view = (over: Partial<SessionView> = {}): SessionView => ({ session: session('s', { taskId: 't-s' }), messages: [], job: null, approvals: [], ...over });
const steps = (v: SessionView) => feedEntries(v).map((x) => (x.kind === 'event' ? x.item.event.type : `card:${x.approval.id}`));

describe('состояние ответа', () => {
  it('без запуска — idle', () => {
    expect(replyOf(null, []).phase).toBe('idle');
  });
  it.each([
    ['queued', 'queued'],
    ['running', 'running'],
    ['waiting_approval', 'paused'],
    ['failed', 'interrupted'],
    ['limit', 'limit'],
    ['done', 'idle'],
  ])('статус %s — фаза %s', (status, phase) => {
    expect(replyOf(job({ status }), []).phase).toBe(phase);
  });
  it('cancelled — idle с пометкой Stopped', () => {
    expect(replyOf(job({ status: 'cancelled' }), [])).toMatchObject({ phase: 'idle', text: 'Stopped' });
  });
  it('идущий запуск с открытым одобрением ждёт владельца', () => {
    expect(replyOf(job(), [approval()]).phase).toBe('waiting');
  });
  it('запаркованное одобрение идущего запуска — уже пауза', () => {
    expect(replyOf(job(), [approval({ parkedAt: '2026-11-01T10:10:02.000Z' })]).phase).toBe('paused');
  });
  it('folder_busy и engine_busy дают свои тексты, не слова сервера', () => {
    const folder = replyOf(job({ status: 'queued', wait: { code: 'folder_busy', text: 'server words' } }), []).text;
    const engine = replyOf(job({ status: 'queued', wait: { code: 'engine_busy', text: 'server words' } }), []).text;
    expect(folder).toMatch(/folder busy/i);
    expect(engine).toMatch(/engine busy/i);
    expect(folder).not.toBe(engine);
  });
  it('другая причина ожидания — текст сервера', () => {
    expect(replyOf(job({ status: 'queued', wait: { code: 'machine_offline', text: 'no machine online' } }), []).text).toBe('no machine online');
  });
});

describe('canSend', () => {
  it.each(['queued', 'running', 'waiting_approval'])('выключена при запуске в %s', (status) => {
    expect(canSend(job({ status }), 'hi')).toBe(false);
  });
  it.each(['done', 'failed', 'cancelled', 'limit'])('включена после %s', (status) => {
    expect(canSend(job({ status }), 'hi')).toBe(true);
  });
  it('пустой текст не отправляется', () => {
    expect(canSend(null, '  ')).toBe(false);
  });
});

describe('лента хода', () => {
  const events = [event(1, { type: 'reading', path: 'a.ts' }), event(2, { type: 'message', text: 'Ready.' })];
  it('пока ответ не записан, последнее message видно', () => {
    expect(steps(view({ job: { job: job(), events } }))).toEqual(['reading', 'message']);
  });
  it('записанный ответ не дублируется последним message', () => {
    const messages = [message('m1', 'assistant', 'Ready.\n', 'j1')];
    expect(steps(view({ messages, job: { job: job({ status: 'done' }), events } }))).toEqual(['reading']);
  });
  it('message с другим текстом остаётся', () => {
    const messages = [message('m1', 'assistant', 'Other', 'j1')];
    expect(steps(view({ messages, job: { job: job({ status: 'done' }), events } }))).toEqual(['reading', 'message']);
  });
  it('служебные события не показываются', () => {
    const noise = [event(1, { type: 'started' }), event(2, { type: 'usage', input: 1 }), event(3, { type: 'done', summary: 'x' })];
    expect(steps(view({ job: { job: job(), events: noise } }))).toEqual([]);
  });
  it('карточка одобрения стоит на месте запроса и заменяет его строку', () => {
    const list = [event(1, { type: 'reading' }), event(2, { type: 'needs_approval', action: 'run npm test' }), event(3, { type: 'thinking' })];
    expect(steps(view({ job: { job: job(), events: list }, approvals: [approval()] }))).toEqual(['reading', 'card:a1', 'thinking']);
  });
  it('после ответа строка запроса возвращается', () => {
    const list = [event(1, { type: 'needs_approval', action: 'run npm test' })];
    expect(steps(view({ job: { job: job(), events: list } }))).toEqual(['needs_approval']);
  });
});

describe('plainText', () => {
  it('убирает эмодзи и стрелку смены движка', () => {
    expect(plainText('\u{1F527} Claude → Codex: limit ✅')).toBe('Claude to Codex: limit');
  });
});

describe('modeNote', () => {
  it('у Codex в папке честно: не спрашивает, изменения без коммита', () => {
    const note = modeNote('codex', 'edit', '/srv/app');
    expect(note).toMatch(/does not ask/);
    expect(note).toMatch(/uncommitted/);
  });
  it('у Claude и без папки подписи нет', () => {
    expect(modeNote('claude', 'edit', '/srv/app')).toBeNull();
    expect(modeNote('codex', 'edit', '')).toBeNull();
  });
});

describe('replayLog', () => {
  const msg = (id: string): Delta => ({ type: 'session.message', data: message(id, 'user', id) });
  it('дельты до первого снимка проигрываются поверх него', () => {
    const log = replayLog();
    const done = log.start();
    log.push(msg('m1'));
    expect(done(view()).messages.map((m) => m.id)).toEqual(['m1']);
  });
  it('перезагрузка получает только дельты после своего старта', () => {
    const log = replayLog();
    log.start();
    log.push(msg('m1'));
    const done = log.start();
    log.push(msg('m2'));
    expect(done(view()).messages.map((m) => m.id)).toEqual(['m2']);
  });
  it('повтор уже учтённой дельты безвреден', () => {
    const log = replayLog();
    const done = log.start();
    log.push(msg('m1'));
    expect(done(view({ messages: [message('m1', 'user', 'm1')] })).messages).toHaveLength(1);
  });
  it('после снимка дельты не копятся', () => {
    const log = replayLog();
    log.start()(view());
    log.push(msg('m1'));
    expect(log.start()(view()).messages).toEqual([]);
  });
});

describe('applyDelta', () => {
  const running = view({ job: { job: job(), events: [event(1, { type: 'thinking' })] }, approvals: [approval()] });
  it('новый запуск сессии начинает ленту заново', () => {
    const next = applyDelta(running, { type: 'job.updated', data: job({ id: 'j2', status: 'queued' }) });
    expect(next.job).toMatchObject({ job: { id: 'j2' }, events: [] });
    expect(next.approvals).toEqual([]);
  });
  it('обновление того же запуска сохраняет ленту', () => {
    const next = applyDelta(running, { type: 'job.updated', data: job({ status: 'done' }) });
    expect(next.job).toMatchObject({ job: { status: 'done' }, events: [{ seq: 1 }] });
  });
  it('запуск чужой задачи не трогает экран', () => {
    expect(applyDelta(running, { type: 'job.updated', data: job({ id: 'x', taskId: 'other' }) })).toBe(running);
  });
  it('событие чужого запуска игнорируется, своё добавляется без повторов', () => {
    expect(applyDelta(running, { type: 'job.event', data: { jobId: 'x', ...event(2, { type: 'thinking' }) } })).toBe(running);
    const once = applyDelta(running, { type: 'job.event', data: { jobId: 'j1', ...event(2, { type: 'thinking' }) } });
    expect(applyDelta(once, { type: 'job.event', data: { jobId: 'j1', ...event(2, { type: 'thinking' }) } }).job!.events).toHaveLength(2);
  });
  it('сообщение приходит один раз', () => {
    const m = message('m1', 'user', 'hi');
    const once = applyDelta(view(), { type: 'session.message', data: m });
    expect(applyDelta(once, { type: 'session.message', data: m }).messages).toEqual([m]);
  });
  it('отвеченное одобрение убирается, новое — добавляется', () => {
    expect(applyDelta(running, { type: 'approval.updated', data: approval({ status: 'approved' }) }).approvals).toEqual([]);
    const added = approval({ id: 'a2' });
    expect(applyDelta(running, { type: 'approval.updated', data: added }).approvals.map((a) => a.id)).toEqual(['a1', 'a2']);
  });
});
