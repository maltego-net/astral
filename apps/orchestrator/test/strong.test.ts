// «Сильная» задача и праздники (шаг 4.5): критерии и порог, исключения, ролевые триггеры, лимиты, зумис, котопарад.
import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db.ts';
import { createCelebrations, isZoomiesTime, strongness, type StrongTask } from '../src/strong.ts';

const ran = (min: number) => ({ status: 'done', startedAt: '2026-10-02T10:00:00.000Z', finishedAt: new Date(Date.parse('2026-10-02T10:00:00.000Z') + min * 60_000).toISOString() });
const task = (p: Record<string, unknown> = {}) => ({ status: 'done', kind: 'task', assignee: 'dev', title: 'Median', target: null, engineSwitches: 0, createdBy: 'me', ...p }) as StrongTask;

describe('strongness', () => {
  it.each([
    ['30 минут работы — 2 балла, мало', task(), { jobs: [ran(30)], kids: [] }, false, 2],
    ['30 минут + смена движка — порог', task({ engineSwitches: 1 }), { jobs: [ran(31)], kids: [] }, true, 3],
    ['эпик закрыт целиком', task({ kind: 'epic', assignee: 'lead' }), { jobs: [ran(1)], kids: [{ status: 'done' }, { status: 'cancelled' }] }, true, 3],
    ['эпик с открытой подзадачей', task({ kind: 'epic', assignee: 'lead' }), { jobs: [ran(1)], kids: [{ status: 'done' }, { status: 'review' }] }, false, 0],
    ['≥ 4 подзадач закрыто — 1 балл', task(), { jobs: [ran(1)], kids: [{ status: 'done' }, { status: 'done' }, { status: 'done' }, { status: 'done' }] }, false, 1],
    ['находка high исправлена', task({ kind: 'finding', title: '[high] SQL injection', createdBy: 'sec', assignee: 'lead' }), { jobs: [ran(1)], kids: [] }, true, 3],
    ['находка medium — нет', task({ kind: 'finding', title: '[medium] typo', createdBy: 'sec' }), { jobs: [ran(1)], kids: [] }, false, 0],
  ] as const)('%s', (_, t, ctx, strong, score) => {
    const r = strongness(t, ctx);
    expect([r.strong, r.score]).toEqual([strong, score]);
  });

  it('отмена, ручное закрытие без работы агента и моя задача — не сильная', () => {
    expect(strongness(task({ status: 'cancelled' }), { jobs: [ran(90)], kids: [] }).strong).toBe(false);
    expect(strongness(task(), { jobs: [{ status: 'queued', startedAt: null, finishedAt: null }], kids: [] }).strong).toBe(false);
    expect(strongness(task({ assignee: 'me' }), { jobs: [ran(90)], kids: [] }).strong).toBe(false);
  });

  it('порог и минуты настраиваются', () => {
    expect(strongness(task(), { jobs: [ran(10)], kids: [], minMinutes: 10, threshold: 2 }).strong).toBe(true);
  });

  it('ролевые триггеры: Lead — эпик, Sec — его находка, Dev — кодовая задача; иначе добыча', () => {
    expect(strongness(task({ kind: 'epic', assignee: 'lead' }), { jobs: [ran(1)], kids: [{ status: 'done' }] }).role).toEqual({ agent: 'lead' });
    expect(strongness(task({ kind: 'finding', title: '[critical] RCE', createdBy: 'sec', assignee: 'lead' }), { jobs: [ran(1)], kids: [] }).role).toEqual({ agent: 'sec' });
    expect(strongness(task({ target: { machineId: 'pc', repoPath: 'D:/r' }, engineSwitches: 1 }), { jobs: [ran(40)], kids: [] }).role).toEqual({ agent: 'dev' });
    expect(strongness(task({ assignee: 'design', engineSwitches: 1 }), { jobs: [ran(40)], kids: [] }).role).toBeUndefined();
  });

  it('причины — по весу: сначала главная', () => {
    expect(strongness(task({ kind: 'epic', assignee: 'lead', engineSwitches: 1 }), { jobs: [ran(45)], kids: [{ status: 'done' }] }).reasons).toEqual(['Epic done', 'Long haul: 45 min', 'Survived an engine switch']);
  });
});

describe('зумис: окно 02:00–04:30 по USER_TZ', () => {
  it('в Берлине, включая ночь перехода на зимнее время', () => {
    expect(isZoomiesTime(Date.parse('2026-10-02T00:30:00Z'), 'Europe/Berlin')).toBe(true); // 02:30 CEST
    expect(isZoomiesTime(Date.parse('2026-10-02T02:29:00Z'), 'Europe/Berlin')).toBe(true); // 04:29
    expect(isZoomiesTime(Date.parse('2026-10-02T02:30:00Z'), 'Europe/Berlin')).toBe(false); // 04:30
    expect(isZoomiesTime(Date.parse('2026-10-02T00:30:00Z'), 'UTC')).toBe(false); // 00:30 UTC
    expect(isZoomiesTime(Date.parse('2026-10-25T01:30:00Z'), 'Europe/Berlin')).toBe(true); // 02:30 CET, второй раз за ночь
    expect(isZoomiesTime(Date.parse('2026-10-25T03:31:00Z'), 'Europe/Berlin')).toBe(false); // 04:31 CET
  });
});

describe('праздники в базе', () => {
  // время — от настоящего: created_at праздника пишет база по своим часам
  function setup(at = Date.now()) {
    const db = openDb(':memory:');
    const sent: { type: string; data: unknown }[] = [];
    const clock = { now: at };
    const c = createCelebrations({ db, tz: 'Europe/Berlin', broadcast: (type, data) => sent.push({ type, data }), now: () => clock.now });
    /** Эпик Lead с одной закрытой подзадачей, над которой поработали. */
    const epic = () => {
      const e = db.tasks.create({ title: 'Epic', assignee: 'lead', kind: 'epic' });
      const kid = db.tasks.create({ title: 'Kid', assignee: 'dev', parentId: e.id });
      const j = db.jobs.create({ taskId: kid.id });
      db.jobs.start(j, 'claude', 'pc');
      db.tasks.patch(kid.id, { status: 'done' });
      return db.tasks.patch(e.id, { status: 'done' })!;
    };
    const celebrated = () => sent.filter((s) => s.type === 'celebrate').map((s) => s.data as { agentId: string; kind: string });
    return { db, c, clock, epic, celebrated, sent };
  }

  it('сильная задача празднуется один раз, причины записаны', () => {
    const { db, c, epic, celebrated } = setup();
    const t = epic();
    c.onTaskChanged(t);
    c.onTaskChanged(db.tasks.get(t.id)!);
    expect(celebrated()).toMatchObject([{ agentId: 'lead', kind: 'role', reasons: ['Epic done'] }]);
    expect(db.tasks.get(t.id)).toMatchObject({ strong: true, strongReasons: ['Epic done'] });
    expect(db.celebrations.list(10, true)).toHaveLength(1);
  });

  it('не чаще раза в 10 минут и не больше 3 в сутки на агента; причины пишутся всё равно', () => {
    const { db, c, clock, epic, celebrated } = setup();
    c.onTaskChanged(epic());
    clock.now += 5 * 60_000;
    const second = epic();
    c.onTaskChanged(second);
    expect(celebrated()).toHaveLength(1);
    expect(db.tasks.get(second.id)!.strong).toBe(true);
    for (let i = 0; i < 4; i++) (clock.now += 11 * 60_000), c.onTaskChanged(epic());
    expect(celebrated()).toHaveLength(3);
    clock.now += 24 * 3_600_000;
    c.onTaskChanged(epic());
    expect(celebrated()).toHaveLength(4);
  });

  it('зумис — раз за ночь на агента', () => {
    const { db, c, celebrated } = setup(Date.parse('2026-10-02T01:00:00Z')); // 03:00 в Берлине
    const t = db.tasks.create({ title: 'Night', assignee: 'dev' });
    c.onAgentFinished(t, 'dev');
    c.onAgentFinished(t, 'dev');
    expect(celebrated()).toMatchObject([{ agentId: 'dev', kind: 'zoomies' }]);
  });

  it('котопарад: 5 закрытых подряд, провал сбрасывает счёт, не чаще раза в сутки', () => {
    const { db, c, clock, sent } = setup();
    const close = () => c.onTaskChanged(db.tasks.patch(db.tasks.create({ title: 'T', assignee: 'dev' }).id, { status: 'done' })!);
    const parades = () => sent.filter((s) => s.type === 'easter_egg').length;
    for (let i = 0; i < 4; i++) close();
    c.onSetback();
    for (let i = 0; i < 4; i++) close();
    expect(parades()).toBe(0);
    close();
    expect(parades()).toBe(1);
    for (let i = 0; i < 5; i++) close();
    expect(parades()).toBe(1);
    clock.now += 24 * 3_600_000;
    close();
    expect(parades()).toBe(2);
  });
});
