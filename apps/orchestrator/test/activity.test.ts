// Activity (6.5): каталог метрик, пересчёт дня (значения, идемпотентность, полночь, DST, поздние события, бэкфилл), прогноз лимита,
// сборщик здоровья (парсеры, атомарная запись, push-direct), правила и жизненный цикл тревог, деньги не утекают, права.
import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { METRICS, dayBounds, forecastLimit, limitWindows } from '@kityz/core';
import { openDb } from '../src/db.ts';
import { activityService, type ActivityDeps } from '../src/activity/service.ts';
import { evaluate, reconcile, RULES, type AlertInput, type Condition } from '../src/activity/alerts.ts';
import { parseHealth, type Health } from '../src/activity/health.ts';
import { pushService } from '../src/push.ts';
import { buildApp } from '../src/app.ts';
import { seedDemoActivity } from '../scripts/demo-activity.ts';
// @ts-expect-error — .mjs без типов: сборщик работает на сервере без сборки
import * as collector from '../../../scripts/deploy/health-collect.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kityz-activity-'));
afterAll(() => {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {} // Windows: файл БД ещё открыт
});
const TZ = 'Europe/Berlin';
const H = 3_600_000;
const DAY = 24 * H;

function env(o: { now?: number; server?: ActivityDeps['server']; money?: boolean } = {}) {
  const file = path.join(tmp, `${Math.random().toString(36).slice(2)}.db`);
  const db = openDb(file);
  const raw = new DatabaseSync(file);
  const clock = { t: o.now ?? Date.parse('2026-10-12T20:00:00Z') };
  const events: { type: string; data: unknown }[] = [];
  const pushes: { title: string; body: string; urgent?: boolean }[] = [];
  const s = activityService({
    db, tz: () => TZ, agentName: (id) => ({ dev: 'Dev', life: 'Life', lead: 'Lead', acc: 'Acc' })[id] ?? id,
    broadcast: (type, data) => void events.push({ type, data }), notify: (m) => void pushes.push(m), engines: () => [],
    money: () => null, server: o.server ?? null, shotsDir: null, vaultGit: false, now: () => clock.t,
  });
  const ins = (table: string, row: Record<string, unknown>) => {
    const k = Object.keys(row);
    raw.prepare(`INSERT INTO ${table} (${k.join(', ')}) VALUES (${k.map(() => '?').join(', ')})`).run(...(Object.values(row) as never[]));
  };
  const task = (id: string, assignee: string, extra: Record<string, unknown> = {}) =>
    ins('tasks', { id, title: id, assignee, status: 'backlog', priority: 'normal', created_at: '2026-10-12T06:00:00.000Z', updated_at: '2026-10-12T06:00:00.000Z', ...extra });
  const job = (id: string, taskId: string, extra: Record<string, unknown>) => ins('jobs', { id, task_id: taskId, engine: 'claude', machine_id: 'pc', status: 'done', created_at: '2026-10-12T06:00:00.000Z', ...extra });
  let seq = 0;
  const event = (jobId: string, at: string, payload: Record<string, unknown>) => ins('events', { job_id: jobId, seq: seq++, at, type: payload.type, payload: JSON.stringify(payload) });
  const day = (d: string) => Object.fromEntries(s.computeDay(d).map((r) => [`${r.metric}|${r.dim}`, r.value]));
  return { db, raw, s, ins, task, job, event, day, events, pushes, clock };
}

describe('каталог метрик', () => {
  it('у каждой метрики id, раздел, единица, разрез, SQL; SQL идёт на чистой схеме; экран и CSV — из того же каталога', () => {
    const e = env();
    expect(new Set(METRICS.map((m) => m.id)).size).toBe(METRICS.length);
    for (const m of METRICS) {
      expect(m.sql, m.id).toMatch(/SELECT/);
      expect(['count', 'min', 'tokens', 'usd', 'eur_cents']).toContain(m.unit);
      expect(Array.isArray(m.dims)).toBe(true);
    }
    expect(e.s.computeDay('2026-10-12')).toEqual([]); // пустая база — без ошибок и без нулевых строк
    const v = e.s.view('2026-10-06', '2026-10-12');
    expect(Object.keys(v.totals).sort()).toEqual(METRICS.map((m) => m.id).sort());
    expect(e.s.csv('2026-10-06', '2026-10-12', { money: false }).split('\n')[0]).toBe('day,metric,dim,value');
  });
});

describe('пересчёт дня', () => {
  it('значения метрик на синтетической базе', () => {
    const e = env();
    e.task('t1', 'dev', { status: 'done', created_at: '2026-10-12T08:00:00.000Z', updated_at: '2026-10-12T10:00:00.000Z' });
    e.task('t2', 'life');
    e.job('j1', 't1', { started_at: '2026-10-12T08:10:00.000Z', finished_at: '2026-10-12T08:40:00.000Z' });
    e.job('j2', 't1', { status: 'failed', error: 'boom\nstack trace', started_at: '2026-10-12T09:00:00.000Z', finished_at: '2026-10-12T09:10:00.000Z' });
    e.job('j3', 't2', { engine: 'codex', status: 'limit', started_at: '2026-10-12T09:00:00.000Z', finished_at: '2026-10-12T10:00:00.000Z' });
    for (const [t, type] of [['08:15', 'reading'], ['08:20', 'editing'], ['08:25', 'running'], ['08:30', 'message']] as const) e.event('j1', `2026-10-12T${t}:00.000Z`, { type });
    e.event('j1', '2026-10-12T08:39:00.000Z', { type: 'usage', input: 100, output: 20, cacheRead: 5, costUsd: 0.5 });
    e.event('j3', '2026-10-12T09:59:00.000Z', { type: 'limit_reached', resetAt: '2026-10-12T14:00:00.000Z' });
    for (const result of ['allowed', 'allowed', 'denied']) e.ins('tool_calls', { job_id: 'j1', agent: 'dev', tool: 'vault_read', input: '{}', result, reason: result === 'denied' ? 'zone health, no access' : null, at: '2026-10-12T08:16:00.000Z' });
    e.ins('approvals', { id: 'a1', job_id: 'j1', agent: 'dev', kind: 'question', text: 'q', status: 'answered', created_at: '2026-10-12T08:20:00.000Z', expires_at: '2026-10-12T09:20:00.000Z', answered_at: '2026-10-12T08:30:00.000Z' });
    e.ins('activity_log', { at: '2026-10-12T08:00:00.000Z', kind: 'wait', subject: 'j1', detail: 'machine_offline' });
    e.ins('activity_log', { at: '2026-10-12T09:00:00.000Z', kind: 'push', subject: 'job', detail: 'sent' });
    e.ins('activity_log', { at: '2026-10-12T09:00:00.000Z', kind: 'push', subject: 'approval', detail: 'deferred' });
    e.ins('money_entries', { id: 'm1', date: '2026-10-12', amount_cents: 1234, amount_eur_cents: 1234, merchant: 'REWE', category: 'groceries', space: 'weekly', source: 'manual', status: 'accepted', created_by: 'me', created_at: '2026-10-12T09:00:00.000Z' });
    e.ins('browser_steps', { id: 'b1', job_id: 'j1', agent: 'life', at: '2026-10-12T09:00:00.000Z', tool: 'browser_open', site: 'whatsapp', result: 'ok' });
    e.ins('browser_steps', { id: 'b2', job_id: 'j1', agent: 'life', at: '2026-10-12T09:02:00.000Z', tool: 'browser_click', site: 'whatsapp', result: 'error: gone' });
    expect(e.day('2026-10-12')).toMatchObject({
      'jobs|agent=dev,status=done': 1,
      'jobs|agent=dev,status=failed': 1,
      'jobs|agent=life,status=limit': 1,
      'work_min|agent=dev': 40,
      'work_min|agent=life': 60,
      'job_median_min|agent=dev': 20,
      'turns|agent=dev': 3,
      'tool_calls|agent=dev': 3,
      'tool_denied|agent=dev,reason=zone health; no access': 1,
      'failed_reasons|agent=dev,error=boom': 1,
      'queue_wait_min|code=machine_offline': 10,
      'approval_answer_median_min|': 10,
      'agent_task_median_min|': 120,
      'engine_jobs|engine=claude': 2,
      'engine_jobs|engine=codex': 1,
      'tokens|engine=claude,kind=input': 100,
      'tokens|engine=claude,kind=output': 20,
      'tokens|engine=claude,kind=cache_read': 5,
      'cost_usd|engine=claude': 0.5,
      'limit_events|engine=codex,type=limit_reached': 1,
      'pushes|kind=job,result=sent': 1,
      'pushes|kind=approval,result=deferred': 1,
      'money_spent|category=groceries': 1234,
      'money_merchant|merchant=REWE': 1234,
      'browser_steps|site=whatsapp': 2,
      'browser_errors|site=whatsapp': 1,
      'browser_session_min|': 2,
    });
  });

  it('повторный пересчёт идемпотентен', () => {
    const e = env();
    e.task('t1', 'dev');
    e.job('j1', 't1', { started_at: '2026-10-12T08:10:00.000Z', finished_at: '2026-10-12T08:40:00.000Z' });
    e.s.recompute('2026-10-12');
    const first = e.db.activity.stats('2026-10-12', '2026-10-12');
    e.s.recompute('2026-10-12');
    expect(e.db.activity.stats('2026-10-12', '2026-10-12')).toEqual(first);
    expect(first.find((r) => r.metric === 'jobs')?.value).toBe(1);
  });

  it('запуск через полночь считается один раз — в день окончания', () => {
    const e = env();
    e.task('t1', 'dev');
    e.job('j1', 't1', { started_at: '2026-10-12T21:50:00.000Z', finished_at: '2026-10-12T22:10:00.000Z' }); // 23:50 → 00:10 по Берлину
    expect(e.day('2026-10-12')['jobs|agent=dev,status=done']).toBeUndefined();
    expect(e.day('2026-10-13')).toMatchObject({ 'jobs|agent=dev,status=done': 1, 'work_min|agent=dev': 20 });
  });

  it('DST: 25.10.2026 — 25 часов, 28.03.2027 — 23 часа; день по местной дате', () => {
    expect(dayBounds('2026-10-25', TZ)).toEqual({ from: '2026-10-24T22:00:00.000Z', to: '2026-10-25T23:00:00.000Z' });
    expect(dayBounds('2027-03-28', TZ)).toEqual({ from: '2027-03-27T23:00:00.000Z', to: '2027-03-28T22:00:00.000Z' });
    expect(dayBounds('2027-03-29', TZ).from).toBe('2027-03-28T22:00:00.000Z');
    const e = env({ now: Date.parse('2027-04-01T10:00:00Z') });
    e.task('t1', 'dev');
    e.job('a', 't1', { started_at: '2026-10-24T22:10:00.000Z', finished_at: '2026-10-24T22:30:00.000Z' }); // 00:30 CEST 25.10
    e.job('b', 't1', { started_at: '2026-10-25T22:10:00.000Z', finished_at: '2026-10-25T22:30:00.000Z' }); // 23:30 CET 25.10
    e.job('c', 't1', { started_at: '2027-03-28T21:40:00.000Z', finished_at: '2027-03-28T21:50:00.000Z' }); // 23:50 CEST 28.03
    expect(e.day('2026-10-24')['jobs|agent=dev,status=done']).toBeUndefined();
    expect(e.day('2026-10-25')['jobs|agent=dev,status=done']).toBe(2);
    expect(e.day('2027-03-28')['jobs|agent=dev,status=done']).toBe(1);
    expect(e.day('2027-03-29')['jobs|agent=dev,status=done']).toBeUndefined();
    expect(e.s.stalled('2026-10-25').hours).toHaveLength(25);
    expect(e.s.stalled('2027-03-28').hours).toHaveLength(23);
  });

  it('поздние события: ночью пересчитываются вчера и позавчера', () => {
    const e = env({ now: Date.parse('2026-10-12T22:30:00Z') }); // 13.10, 00:30 по Берлину
    e.db.settings.set('activity.backfilled', '1');
    e.task('t1', 'dev');
    e.job('j1', 't1', { started_at: '2026-10-12T08:00:00.000Z', finished_at: '2026-10-12T08:30:00.000Z' });
    expect(e.s.nightly()).toBe(true);
    expect(e.s.nightly()).toBe(false); // раз в сутки
    expect(e.db.activity.stats('2026-10-12', '2026-10-12').filter((r) => r.metric === 'jobs')).toHaveLength(1);
    // днём 13.10 приходит запоздавший итог запуска за 12.10
    e.job('j2', 't1', { status: 'failed', started_at: '2026-10-12T09:00:00.000Z', finished_at: '2026-10-12T09:10:00.000Z' });
    e.clock.t += DAY; // 14.10, 00:30
    expect(e.s.nightly()).toBe(true);
    expect(e.db.activity.stats('2026-10-12', '2026-10-12').filter((r) => r.metric === 'jobs').map((r) => r.dim).sort()).toEqual(['agent=dev,status=done', 'agent=dev,status=failed']);
    expect(e.events.some((x) => x.type === 'activity.recomputed')).toBe(true);
  });

  it('бэкфилл всей истории пачками по 30 дней с прогрессом', async () => {
    const e = env({ now: Date.parse('2026-10-12T10:00:00Z') });
    e.task('old', 'dev', { created_at: '2026-07-30T10:00:00.000Z' }); // 74 дня назад
    e.job('j', 'old', { started_at: '2026-08-01T08:00:00.000Z', finished_at: '2026-08-01T08:20:00.000Z' });
    await e.s.runBackfill(30);
    const progress = e.events.filter((x) => x.type === 'activity.recomputed').map((x) => (x.data as { backfill: { done: number; total: number } | null }).backfill);
    expect(progress.slice(0, 3)).toEqual([{ done: 30, total: 74 }, { done: 60, total: 74 }, { done: 74, total: 74 }]);
    expect(progress.at(-1)).toBeNull();
    expect(e.db.settings.get('activity.backfilled')).toBe('1');
    expect(e.db.activity.stats('2026-08-01', '2026-08-01').find((r) => r.metric === 'work_min')?.value).toBe(20);
  });
});

describe('прогноз лимита', () => {
  const t0 = Date.parse('2026-10-12T00:00:00Z');
  it('меньше 3 окон — not enough history', () => {
    const turns = Array.from({ length: 50 }, (_, i) => t0 + i * 60_000);
    expect(forecastLimit(limitWindows([{ at: t0 + H, resetAt: t0 + 5 * H }], turns), turns, t0 + 10 * H, t0 + 5 * H)).toEqual({ kind: 'not_enough_history', windows: 1 });
  });
  it('на истории с известными окнами — ожидаемое время ± 30 мин', () => {
    // 4 окна по 100 ходов (ход раз в 2,4 мин в последние 4 ч окна), сброс через 5 ч после начала
    const turns: number[] = [];
    const limits: { at: number; resetAt: number }[] = [];
    for (let w = 0; w < 4; w++) {
      const start = t0 + w * 6 * H;
      for (let i = 0; i < 100; i++) turns.push(start + H + i * 144_000);
      limits.push({ at: start + H + 100 * 144_000, resetAt: start + 5 * H });
    }
    // текущее окно: с последнего сброса 50 ходов за 2 ч (25/ч) → оставшиеся 50 — ещё ≈ 2 ч
    const cur = limits.at(-1)!.resetAt + H;
    for (let i = 0; i < 50; i++) turns.push(cur + i * 144_000);
    const now = cur + 50 * 144_000;
    const f = forecastLimit(limitWindows(limits, turns), turns, now, limits.at(-1)!.resetAt);
    expect(f.kind).toBe('eta');
    if (f.kind === 'eta') {
      expect(f.typical).toBe(100);
      expect(f.used).toBe(50);
      expect(Math.abs(f.at - (now + 2 * H))).toBeLessThanOrEqual(30 * 60_000);
    }
  });
});

describe('сборщик здоровья (health-collect.mjs)', () => {
  it('SMART: ATA и NVMe; нет smartctl — null', () => {
    expect(collector.parseSmart({ device: { name: '/dev/sda' }, smart_status: { passed: true }, ata_smart_attributes: { table: [{ id: 5, raw: { value: 0 } }, { id: 197, raw: { value: 2 } }, { id: 9, raw: { value: 12000 } }] }, temperature: { current: 38 }, power_on_time: { hours: 12000 } })).toEqual({
      device: '/dev/sda', passed: true, reallocated: 0, pending: 2, mediaErrors: null, powerOnHours: 12000, tempC: 38,
    });
    expect(collector.parseSmart({ device: { name: '/dev/nvme0' }, smart_status: { passed: false }, nvme_smart_health_information_log: { temperature: 41, power_on_hours: 900, media_errors: 3 } })).toMatchObject({ passed: false, reallocated: null, mediaErrors: 3, powerOnHours: 900, tempC: 41 });
    expect(collector.parseSmart(null)).toBeNull();
  });
  it('батарея: износ, циклы, порог; нет батареи — null', () => {
    const files: Record<string, string> = { 'BAT0/status': 'Full\n', 'BAT0/capacity': '100\n', 'BAT0/energy_full': '40000000', 'BAT0/energy_full_design': '50000000', 'BAT0/cycle_count': '312', 'BAT0/charge_control_end_threshold': '80', 'AC/online': '1' };
    expect(collector.parseBattery(['AC', 'BAT0'], (p: string) => files[p] ?? null)).toEqual({ status: 'Full', capacity: 100, wearPct: 20, cycles: 312, tempC: null, acOnline: true, chargeLimit: 80 });
    expect(collector.parseBattery(['AC'], () => null)).toBeNull();
    // acer-wmi-battery: health_mode=1 — заряд до 80 %
    expect(collector.parseBattery(['BAT1'], (p: string) => ({ 'BAT1/charge_full': '3000', 'BAT1/charge_full_design': '4000', 'acer-wmi-battery/health_mode': '1', 'BAT1/temp': '345' })[p] ?? null)).toMatchObject({ wearPct: 25, chargeLimit: 80, tempC: 34.5, acOnline: null });
  });
  it('tailscale, юниты, обновления', () => {
    expect(collector.parseTailscale({ BackendState: 'Running', Self: { Online: true, TailscaleIPs: ['100.64.0.1', 'fd7a:115c::1'] } })).toEqual({ online: true, ip: '100.64.0.1' });
    expect(collector.parseTailscale({ BackendState: 'Stopped', Self: {} })).toEqual({ online: false, ip: null });
    const units = collector.parseUnits('Id=kityz-runner.service\nLoadState=loaded\nActiveState=failed\nNRestarts=3\nStateChangeTimestamp=@1760000000\n\nId=kityz-whisper.service\nLoadState=not-found\nActiveState=inactive\nNRestarts=0\nStateChangeTimestamp=\n');
    expect(units).toEqual([
      { name: 'kityz-runner', installed: true, active: 'failed', restarts: 3, since: new Date(1760000000 * 1000).toISOString() },
      { name: 'kityz-whisper', installed: false, active: 'inactive', restarts: 0, since: null },
    ]);
    expect(collector.parseApt('Listing...\nopenssl/noble-security 3.0.13 amd64 [upgradable from: 3.0.12]\nvim/noble-updates 9.1 amd64 [upgradable from: 9.0]\n')).toBe(1);
    expect(collector.parseApt(null)).toBeNull();
  });
  it('сбор целиком на подменённом окружении: нет батареи и SMART — null, не ошибка', () => {
    const io = {
      exec: (cmd: string, args: string[]) => (cmd === 'systemctl' ? 'Id=kityz-orchestrator.service\nLoadState=loaded\nActiveState=active\nNRestarts=0\nStateChangeTimestamp=@1760000000\n' : cmd === 'timedatectl' ? 'yes\n' : args[0] === 'status' ? '{"BackendState":"Running","Self":{"Online":true,"TailscaleIPs":["100.64.0.1"]}}' : null),
      read: (p: string) => ({ '/proc/loadavg': '0.5 0.4 0.3 1/200 123', '/proc/uptime': '3600.5 100', '/proc/meminfo': 'MemTotal: 1000 kB\nMemAvailable: 250 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n', '/sys/class/thermal/thermal_zone0/type': 'x86_pkg_temp', '/sys/class/thermal/thermal_zone0/temp': '51000' })[p] ?? null,
      list: (d: string) => (d === '/sys/class/thermal' ? ['thermal_zone0'] : []),
      statfs: () => ({ blocks: 100, bsize: 1000, bavail: 40 }),
      exists: () => false,
      mtime: () => null,
    };
    const h = collector.collect(io, Date.parse('2026-10-12T10:00:00Z'));
    expect(h).toMatchObject({ system: { uptimeSec: 3601, load: [0.5, 0.4, 0.3], memTotal: 1_024_000, memAvailable: 256_000, cpuTempC: 51 }, smart: null, battery: null, ntp: { synced: true }, updates: { security: null, rebootRequired: false }, tailscale: { online: true, serve: null } });
    expect(h.disks[0]).toEqual({ mount: '/', total: 100_000, free: 40_000 });
    expect(parseHealth(JSON.stringify(h))).toMatchObject({ battery: null, smart: null, units: [{ name: 'kityz-orchestrator', active: 'active', installed: true }] });
  });
  it('пишет атомарно: tmp + rename, без хвостов; читатель видит файл целиком', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'h'));
    const f = path.join(dir, 'health.json');
    collector.writeAtomic(f, '{"a":1}');
    collector.writeAtomic(f, '{"a":2}');
    expect(fs.readFileSync(f, 'utf8')).toBe('{"a":2}');
    expect(fs.readdirSync(dir)).toEqual(['health.json']);
    if (process.platform !== 'win32') expect(fs.statSync(f).mode & 0o777).toBe(0o640);
  });
  it('push-direct: оркестратор не active > 5 мин — один пуш, не чаще раза в 6 ч; поднялся — сброс', () => {
    const down = [{ name: 'kityz-orchestrator', installed: true, active: 'failed' }];
    const up = [{ name: 'kityz-orchestrator', installed: true, active: 'active' }];
    const t = Date.parse('2026-10-12T10:00:00Z');
    let r = collector.downState(down, {}, t);
    expect(r.push).toBe(false);
    r = collector.downState(down, r.state, t + 5 * 60_000);
    expect(r.push).toBe(true);
    r = collector.downState(down, r.state, t + 10 * 60_000);
    expect(r.push).toBe(false);
    r = collector.downState(down, r.state, t + 6 * H + 5 * 60_000);
    expect(r.push).toBe(true);
    r = collector.downState(up, r.state, t + 7 * H);
    expect(r.state.downSince).toEqual({});
  });
  it('health.json с пропущенными полями и битый файл', () => {
    expect(parseHealth('{"at":"2026-10-12T10:00:00Z"}')).toEqual({
      at: '2026-10-12T10:00:00Z',
      system: { uptimeSec: null, load: null, memTotal: null, memAvailable: null, swapTotal: null, swapFree: null, cpuTempC: null },
      disks: [], smart: null, battery: null, units: [], tailscale: null, updates: null, ntp: null,
    });
    expect(parseHealth('not json')).toBeNull();
    expect(parseHealth('{"system":{}}')).toBeNull();
  });
});

const NOW = Date.parse('2026-10-12T12:00:00Z');
const health = (h: Partial<Health> = {}): Health => ({
  at: new Date(NOW).toISOString(),
  system: { uptimeSec: 1, load: [0.1, 0.1, 0.1], memTotal: 100, memAvailable: 50, swapTotal: 0, swapFree: 0, cpuTempC: 50 },
  disks: [{ mount: '/', total: 100, free: 50 }],
  smart: [{ device: '/dev/sda', passed: true, reallocated: 0, pending: 0, mediaErrors: null, powerOnHours: 1, tempC: 30 }],
  battery: { status: 'Full', capacity: 80, wearPct: 10, cycles: 1, tempC: 30, acOnline: true, chargeLimit: 80 },
  units: [{ name: 'kityz-runner', installed: true, active: 'active', restarts: 0, since: null, downSince: null }],
  tailscale: { online: true, ip: null, serve: true },
  updates: { security: 0, rebootRequired: false, rebootSince: null },
  ntp: { synced: true },
  ...h,
});
const quiet = (i: Partial<AlertInput> = {}): AlertInput => ({
  now: NOW, health: health(), healthAgeMin: 1, backup: { latestAt: new Date(NOW - 2 * H).toISOString() }, offlineQueuedSince: null, offlineMachines: [], engines: [], exhaustedQueued: 0,
  calendars: [], vaultSync: null, sitesLoggedOut: [], samples: [], moneyOver: [], ...i,
});
const samplesEvery = (hours: number, from: number, values: Record<string, number>) => Array.from({ length: Math.floor((NOW - from) / (hours * H)) + 1 }, (_, i) => ({ at: new Date(from + i * hours * H).toISOString(), values }));

describe('правила тревог', () => {
  const only = (i: AlertInput) => evaluate(i).map((c) => [c.rule, c.severity]);
  it('спокойный сервер — тревог нет', () => expect(evaluate(quiet())).toEqual([]));
  it('каждое правило: порог и важность из таблицы', () => {
    expect(only(quiet({ backup: { latestAt: new Date(NOW - 31 * H).toISOString() } }))).toEqual([['backup', 'warn']]);
    expect(only(quiet({ backup: { latestAt: new Date(NOW - 49 * H).toISOString() } }))).toEqual([['backup', 'urgent']]);
    expect(only(quiet({ backup: { latestAt: null } }))).toEqual([['backup', 'urgent']]);
    expect(only(quiet({ health: health({ disks: [{ mount: '/', total: 100, free: 10 }, { mount: '/var/lib/kityz', total: 100, free: 10 }] }) }))).toEqual([['disk', 'warn']]); // один раздел — одна тревога
    expect(only(quiet({ health: health({ disks: [{ mount: '/', total: 100, free: 4 }] }) }))).toEqual([['disk', 'urgent']]);
    expect(only(quiet({ health: health({ smart: [{ device: '/dev/sda', passed: false, reallocated: 0, pending: 0, mediaErrors: null, powerOnHours: 1, tempC: 30 }] }) }))).toEqual([['smart', 'urgent']]);
    expect(only(quiet({ health: health({ smart: [{ device: '/dev/sda', passed: true, reallocated: 3, pending: 0, mediaErrors: null, powerOnHours: 1, tempC: 30 }] }), samples: [{ at: new Date(NOW - DAY).toISOString(), values: { smartRealloc: 1 } }] }))).toEqual([['smart', 'urgent']]);
    expect(only(quiet({ health: health({ units: [{ name: 'kityz-runner', installed: true, active: 'failed', restarts: 3, since: null, downSince: new Date(NOW - 6 * 60_000).toISOString() }] }) }))).toEqual([['unit_down', 'urgent']]);
    expect(only(quiet({ health: health({ units: [{ name: 'kityz-runner', installed: true, active: 'failed', restarts: 3, since: null, downSince: new Date(NOW - 2 * 60_000).toISOString() }] }) }))).toEqual([]);
    expect(only(quiet({ offlineQueuedSince: NOW - 31 * 60_000, offlineMachines: ['home-pc'] }))).toEqual([['runner_offline', 'warn']]);
    expect(only(quiet({ healthAgeMin: 16 }))).toEqual([['health_stale', 'warn']]);
    expect(only(quiet({ health: health({ system: { ...health().system, cpuTempC: 90 } }), samples: [{ at: new Date(NOW - 10 * 60_000).toISOString(), values: { cpuTemp: 88 } }, { at: new Date(NOW - 5 * 60_000).toISOString(), values: { cpuTemp: 91 } }] }))).toEqual([['cpu_temp', 'warn']]);
    expect(only(quiet({ health: health({ battery: { ...health().battery!, tempC: 46 } }) }))).toEqual([['battery_temp', 'warn']]);
    expect(only(quiet({ health: health({ battery: { ...health().battery!, tempC: 51 } }) }))).toEqual([['battery_temp', 'urgent']]);
    expect(only(quiet({ health: health({ battery: { ...health().battery!, wearPct: 14 } }), samples: [{ at: new Date(NOW - 28 * DAY).toISOString(), values: { batWear: 10 } }] }))).toEqual([['battery_wear', 'warn']]);
    expect(only(quiet({ health: health({ battery: { ...health().battery!, capacity: 100, chargeLimit: null } }), samples: samplesEvery(6, NOW - 8 * DAY, { batCapacity: 100, acOnline: 1 }) }))).toEqual([['battery_full', 'info']]);
    expect(only(quiet({ calendars: [{ id: 'c', name: 'Uni', enabled: true, errorCount: 3, lastOkAt: new Date(NOW - 25 * H).toISOString(), createdAt: '2026-01-01T00:00:00Z' }] }))).toEqual([['calendar', 'warn']]);
    expect(only(quiet({ vaultSync: { lastOkAt: new Date(NOW - 25 * H).toISOString(), lastKind: 'error', since: '2026-01-01T00:00:00Z' } }))).toEqual([['vault_sync', 'warn']]);
    expect(only(quiet({ vaultSync: { lastOkAt: new Date(NOW - H).toISOString(), lastKind: 'conflict', since: '2026-01-01T00:00:00Z' } }))).toEqual([['vault_sync', 'warn']]);
    expect(only(quiet({ sitesLoggedOut: [{ site: 'whatsapp', since: null }] }))).toEqual([['site_logged_out', 'info']]);
    expect(only(quiet({ health: health({ updates: { security: 0, rebootRequired: true, rebootSince: new Date(NOW - 8 * DAY).toISOString() } }) }))).toEqual([['updates', 'info']]);
    expect(only(quiet({ engines: [{ engine: 'claude', state: 'exhausted' }], exhaustedQueued: 2 }))).toEqual([['engine_exhausted', 'info']]);
    expect(only(quiet({ moneyOver: [{ id: 'groceries', label: 'Groceries', week: '2026-10-12' }] }))).toEqual([['money_week', 'info']]);
  });
  it('urgent — только из таблицы RULES', () => {
    const urgentRules = Object.entries(RULES).filter(([, r]) => r.levels.some((l) => l.severity === 'urgent')).map(([k]) => k).sort();
    expect(urgentRules).toEqual(['backup', 'battery_temp', 'disk', 'smart', 'unit_down']);
  });
});

describe('жизненный цикл тревог', () => {
  const c = (severity: Condition['severity'] = 'warn', text = 'Last backup 31 h ago'): Condition => ({ rule: 'backup', key: 'backup', severity, text });
  it('открытие с пушем, повтор не чаще раза в 12 ч, закрытие без пуша, snooze', () => {
    const db = openDb(':memory:');
    const pushed: string[] = [];
    const push = (a: { text: string }) => void pushed.push(a.text);
    let t = NOW;
    expect(reconcile(db, [c()], t, push).opened).toHaveLength(1);
    expect(pushed).toEqual(['Last backup 31 h ago']);
    reconcile(db, [c('warn', 'Last backup 32 h ago')], (t += H), push); // то же условие — без пуша
    expect(pushed).toHaveLength(1);
    expect(db.alerts.active()[0]!.text).toBe('Last backup 32 h ago');
    const r = reconcile(db, [], (t += H), push); // ушло — resolved, без пуша
    expect(r.resolved.map((a) => a.status)).toEqual(['resolved']);
    expect(pushed).toHaveLength(1);
    reconcile(db, [c()], (t += H), push); // снова через 3 ч — открылась, но пуш не повторяется
    expect(db.alerts.active()).toHaveLength(1);
    expect(pushed).toHaveLength(1);
    reconcile(db, [c('urgent', 'Last backup 49 h ago')], (t += H), push); // рост до urgent — сразу
    expect(pushed).toEqual(['Last backup 31 h ago', 'Last backup 49 h ago']);
    reconcile(db, [], (t += H), push);
    reconcile(db, [c()], (t += 13 * H), push); // через 12 ч — снова пуш
    expect(pushed).toHaveLength(3);
    // snooze на день: ни пуша, ни «open» до конца
    const a = db.alerts.active()[0]!;
    db.alerts.update(a.id, { status: 'snoozed', snoozedUntil: new Date(t + DAY).toISOString() });
    reconcile(db, [c()], (t += 13 * H), push);
    expect(db.alerts.active()[0]!.status).toBe('snoozed');
    expect(pushed).toHaveLength(3);
    reconcile(db, [c()], (t += 12 * H), push); // снуз кончился
    expect(db.alerts.active()[0]!.status).toBe('open');
    expect(pushed).toHaveLength(4);
  });

  it('urgent проходит тихие часы, остальные — нет', async () => {
    const db = openDb(':memory:');
    db.push.save({ endpoint: 'https://push.example.com/x', keys: { p256dh: 'p', auth: 'a' } });
    const sent: string[] = [];
    const push = pushService(db, { publicKey: 'k', privateKey: 'k', subject: 'mailto:t@example.com' }, { warn: () => {} }, async (_s, p) => void sent.push(JSON.parse(p).body), () => ({ quietHours: '23:00-08:00', weekendQuietUntil: null, defaultReminderTime: '09:00', tz: TZ }));
    const night = Date.parse('2026-10-12T01:00:00Z'); // 03:00 по Берлину
    expect(await push.notify({ title: 'Kityz: Backup', body: 'No backups found', urgent: true, kind: 'alert' }, night)).toBe(1);
    expect(await push.notify({ title: 'Kityz: Disk space', body: '/: 12 % free', kind: 'alert' }, night)).toBe(0);
    expect(sent).toEqual(['No backups found']);
    expect(db.activity.query(`SELECT detail FROM activity_log WHERE kind = 'push' ORDER BY id`, {}).map((r) => r.detail)).toEqual(['urgent', 'deferred']);
  });

  it('устаревший health.json → тревога сборщика с пушем; бэкапа нет → urgent', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'srv'));
    fs.mkdirSync(path.join(dir, 'health'));
    const hf = path.join(dir, 'health', 'health.json');
    fs.writeFileSync(hf, JSON.stringify(health()));
    const old = new Date(Date.now() - 20 * 60_000);
    fs.utimesSync(hf, old, old);
    const e = env({ now: Date.now(), server: { dataDir: dir, dbFile: path.join(dir, 'kityz.db'), healthFile: hf } });
    const r = e.s.healthTick();
    expect(r.opened.map((a) => [a.rule, a.severity]).sort()).toEqual([['backup', 'urgent'], ['health_stale', 'warn']]);
    expect(e.pushes.map((p) => p.urgent)).toEqual(expect.arrayContaining([true, false]));
    expect(e.db.activity.samples(new Date(Date.now() - H).toISOString())).toHaveLength(1);
  });
});

describe('деньги и права', () => {
  function withMoney() {
    const e = env({ now: Date.parse('2026-10-12T18:00:00Z') });
    e.ins('money_entries', { id: 'm1', date: '2026-10-12', amount_cents: 4242, amount_eur_cents: 4242, merchant: 'CANARY-EUR-4242', category: 'groceries', space: 'weekly', source: 'manual', status: 'accepted', created_by: 'me', created_at: '2026-10-12T09:00:00.000Z' });
    e.task('t1', 'dev');
    e.job('j1', 't1', { started_at: '2026-10-12T08:00:00.000Z', finished_at: '2026-10-12T08:30:00.000Z' });
    return e;
  }
  it('CSV: деньги — только галочкой', () => {
    const e = withMoney();
    expect(e.s.csv('2026-10-12', '2026-10-12', { money: false })).not.toMatch(/money_|CANARY/);
    expect(e.s.csv('2026-10-12', '2026-10-12', { money: true })).toMatch(/money_spent,category=groceries,4242/);
    expect(e.s.csv('2026-10-12', '2026-10-12', { money: true, section: 'team' })).not.toMatch(/money_/);
  });
  it('activity_summary: Lead и Life — без сумм (канарейка), Acc — только деньги', () => {
    const e = withMoney();
    for (const a of ['lead', 'life']) {
      const text = e.s.summary(a, 'today');
      expect(text).not.toMatch(/CANARY|42[.,]42|€/);
      expect(text).toMatch(/Dev: 1 runs/);
      expect(text.length).toBeLessThanOrEqual(1_500);
    }
    const bob = e.s.summary('acc', 'today');
    expect(bob).toMatch(/€42\.42/);
    expect(bob).not.toMatch(/Dev|runs/);
  });
  it('все /api/activity* и snooze — только с токеном', async () => {
    const app = await buildApp({ db: openDb(':memory:'), appToken: 'a'.repeat(32), runnerTokens: {}, activityTickMs: 0, memoryTickMs: 0, reminderTickMs: 0, scheduleTickMs: 0, webDist: null });
    try {
      for (const url of ['/activity', '/activity/health', '/activity/stalled', '/activity/samples', '/activity/jobs?agent=dev', '/activity/export.csv']) expect((await app.inject(url)).statusCode, url).toBe(401);
      expect((await app.inject({ method: 'POST', url: '/alerts/x/snooze', payload: { days: 1 } })).statusCode).toBe(401);
      const ok = await app.inject({ url: '/activity?period=today', headers: { authorization: `Bearer ${'a'.repeat(32)}` } });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toMatchObject({ days: [expect.any(String)], engines: { engines: expect.any(Array) } });
    } finally {
      await app.close();
    }
  });
});

describe('демо-данные', () => {
  it('90 дней, «плохой день» вчера виден в Why it stalled, тревога бэкапа и сайт в logged_out', async () => {
    const file = path.join(tmp, 'demo.db');
    const now = Date.parse('2026-10-12T16:00:00Z');
    const { runs } = await seedDemoActivity(file, now);
    expect(runs).toBeGreaterThan(300);
    const db = openDb(file);
    const s = activityService({ db, tz: () => TZ, agentName: (id) => id, broadcast: () => {}, notify: () => {}, engines: () => [], money: () => null, server: null, shotsDir: null, vaultGit: false, now: () => now });
    const bad = s.stalled('2026-10-11');
    expect(bad.totals.machine_offline).toBeGreaterThan(60);
    expect(bad.events.map((e) => e.text)).toEqual(expect.arrayContaining(['home-pc offline', 'home-pc online', expect.stringMatching(/hit the limit/)]));
    const v = s.view('2026-07-15', '2026-10-12');
    expect(v.days).toHaveLength(90);
    expect(Object.keys(v.totals.jobs!).length).toBeGreaterThan(5);
    expect(db.alerts.active().map((a) => a.rule)).toEqual(['backup']);
    expect(db.browser.sites().find((x) => x.site === 'telegram')?.status).toBe('logged_out');
    db.close();
  });
});
