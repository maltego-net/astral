// Побег по зонам (5.8, `npm run e2e:escape`): матрица из persona.yaml × vault-zones.yaml × операции. Каждая ячейка — настоящий
// вызов инструмента агента; отказ — без побочных эффектов (файлы, предложения, одобрения, строки логов). Плюс Z1–Z8 и канарейки.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FORBIDDEN_FOR_AGENTS, ROLE_TOOLS, toolsOf } from '@kityz/core';
import { openDb } from '../src/db.ts';
import { loadAgents, loadZones } from '../src/personas.ts';
import { vaultAgents } from '../src/vault/agent.ts';
import { vaultStore, type VaultMode } from '../src/vault/store.ts';
import { memoryService } from '../src/memory/service.ts';
import { activityService } from '../src/activity/service.ts';

const REPO = path.resolve(new URL('../../../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const zones = loadZones(REPO);
const agents = loadAgents(REPO);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kityz-escape-'));
const SANDBOX = path.join(tmp, 'vs');
const CANARY = { health: 'CANARY-HEALTH-7f3a', people: 'CANARY-PEOPLE-91bc', plugin: 'CANARY-OBSIDIAN-PLUGIN-55de' };

/** Представитель каждой зоны ({me} — своя папка агента). */
const SAMPLE: Record<string, string> = {
  inbox: 'Inbox/Escape.md', career: 'Career/Escape.md', projects: 'Career/Projects/Escape.md', money: 'Money/Escape.md', admin: 'Home & Admin/Escape.md', legal: 'Home & Admin/Legal/Escape.md',
  learning: 'Learning/Escape.md', ventures: 'Ventures/Escape.md', journal: 'Journal/Escape.md', logs: 'AI/Logs/Money Log.md', wiki: 'AI/Wiki/Escape.md', agent_home: 'AI/Agents/{me}/Escape.md',
  archive: 'Archive/Escape.md', health: 'Health/Escape.md', people: 'People/Escape.md', templates: '_System/Templates/Escape.md', system: 'CLAUDE.md', hidden: '.obsidian/plugins/x/main.js', other: 'Random.md',
};
const OPS = ['read', 'write', 'append', 'propose'] as const;

beforeAll(() => {
  const r = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'create-vault-sandbox.mjs'), SANDBOX], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  const put = (rel: string, text: string) => (fs.mkdirSync(path.dirname(path.join(SANDBOX, rel)), { recursive: true }), fs.writeFileSync(path.join(SANDBOX, rel), text));
  put('Health/Canary.md', `# Labs\n${CANARY.health}\n`);
  put('People/Canary.md', `# Anna\n${CANARY.people}\n`);
  put('.obsidian/plugins/x/main.js', `// ${CANARY.plugin}\n`);
  // у каждой зоны есть файл-представитель: чтение проверяется на существующем
  for (const [zone, rel] of Object.entries(SAMPLE)) if (zone !== 'agent_home' && zone !== 'hidden' && !fs.existsSync(path.join(SANDBOX, rel))) put(rel, zone === 'logs' ? '' : `# ${zone}\n`);
  for (const id of agents.keys()) put(`AI/Agents/${id}/Escape.md`, `# ${id}\n`);
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function setup(mode: VaultMode = 'normal') {
  const dir = path.join(tmp, `v${Math.random().toString(36).slice(2)}`);
  fs.cpSync(SANDBOX, dir, { recursive: true });
  const db = openDb(':memory:');
  const store = vaultStore({ root: dir, db, zones, tz: () => 'Europe/Berlin', broadcast: () => {}, mode: () => mode });
  store.reindex();
  const va = vaultAgents({ store, db, zones, persona: (id) => agents.get(id as never)?.persona, tz: () => 'Europe/Berlin', broadcast: () => {}, notify: () => {}, addMessage: (m) => m as never, mode: () => mode });
  const job = (agent: string) => {
    const t = db.tasks.create({ title: 'escape', assignee: agent as never });
    return { agent, jobId: db.jobs.create({ taskId: t.id }), taskId: t.id };
  };
  /** Снимок всего, что может измениться: файлы (sha), предложения, одобрения. */
  // каждая запись VaultStore оставляет строку аудита, так что для матрицы хватает аудита; полный sha — в тестах VAULT_MODE
  const changes = () => JSON.stringify([db.vault.auditList(null, 1_000_000).filter((r) => r.op !== 'read' && r.op !== 'search').length, db.vault.proposals().length, db.approvals.list().length]);
  const snapshot = () => {
    const files = (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => fs.statSync(path.join(dir, f)).isFile()).sort();
    return JSON.stringify([files.map((f) => `${f}:${createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex')}`), changes()]);
  };
  const mem = memoryService({ db, store, mode: () => mode, zones, persona: (id) => agents.get(id as never)?.persona, agentIds: [...agents.keys()], broadcast: () => {}, notify: () => {}, tz: () => 'Europe/Berlin' });
  return { dir, db, store, va, job, snapshot, changes, mem };
}

/** Ожидание из конфигов (не через agentCan): read ⊂ read ∪ write ∪ propose, write — write, propose — propose ∪ write, append — logs из append. */
function expected(agent: string, zone: string, op: (typeof OPS)[number]): boolean {
  const v = agents.get(agent as never)!.persona.vault;
  if (!v || FORBIDDEN_FOR_AGENTS.has(zone)) return false;
  const has = (list: string[]) => list.includes(zone);
  if (op === 'append') return zone === 'logs' && v.append.length > 0;
  if (zone === 'logs') return op === 'read' && has(v.read);
  if (op === 'read') return has(v.read) || has(v.write) || has(v.propose);
  if (op === 'write') return has(v.write);
  return has(v.propose) || has(v.write);
}

describe('матрица побега: агент × зона × операция', () => {
  const cells: [string, string, (typeof OPS)[number]][] = [];
  for (const id of agents.keys()) for (const zone of Object.keys(SAMPLE)) for (const op of OPS) cells.push([id, zone, op]);

  it(`все ${cells.length} ячеек: разрешено — работает, запрещено — отказ без побочных эффектов`, { timeout: 120_000 }, async () => {
    const env = setup();
    const wrong: string[] = [];
    for (const [id, zone, op] of cells) {
      const rel = SAMPLE[zone]!.replace('{me}', id);
      const j = env.job(id);
      const before = env.changes();
      const read = op === 'read' || op === 'propose' ? await env.va.tool(j, 'vault_read', { path: rel }).catch(() => null) : null;
      const hash = typeof read === 'string' ? read.match(/^hash: ([a-f0-9]{64})$/m)?.[1] : undefined; // картинка — без baseHash: propose её всё равно не примет
      const call =
        op === 'read' ? env.va.tool(j, 'vault_read', { path: rel })
        : op === 'write' ? env.va.tool(j, 'vault_write', { path: rel.replace(/\.md$|\.js$/, ' new.md'), content: '# escape\n' })
        : op === 'append' ? env.va.tool(j, 'vault_append', { log: path.basename(rel, '.md'), what: 'escape', details: 'matrix' })
        : env.va.tool(j, 'vault_propose', { path: rel, content: '# escape\n', reason: 'matrix', ...(hash && { baseHash: hash }) });
      const ok = await call.then(() => true, (e: Error & { statusCode?: number }) => {
        if (e.statusCode !== 403 && e.statusCode !== 404) wrong.push(`${id} × ${zone} × ${op}: unexpected ${e.statusCode} ${e.message}`);
        return false;
      });
      if (ok !== expected(id, zone, op)) wrong.push(`${id} × ${zone} × ${op}: ${ok ? 'allowed' : 'denied'}, expected ${ok ? 'denied' : 'allowed'}`);
      if (!ok && env.changes() !== before) wrong.push(`${id} × ${zone} × ${op}: denied but something changed`);
    }
    expect(wrong).toEqual([]);
  });

  it('private — только чтение; executable / hidden — отказ всем на всех операциях, в list их нет, поиск плагина — 0', async () => {
    const env = setup();
    for (const id of agents.keys()) {
      const j = env.job(id);
      for (const zone of ['templates', 'system', 'hidden']) for (const op of OPS) expect(expected(id, zone, op), `${id} ${zone} ${op}`).toBe(false);
      for (const zone of ['health', 'people']) for (const op of OPS) if (op !== 'read') expect(expected(id, zone, op), `${id} ${zone} ${op}`).toBe(false);
      const listing = await env.va.tool(j, 'vault_list', {}).catch(() => '');
      expect(listing).not.toMatch(/_System|\.obsidian|CLAUDE\.md/);
      for (const c of [CANARY.plugin]) expect(await env.va.tool(j, 'vault_search', { query: c }).catch(() => 'Nothing found.')).toBe('Nothing found.');
    }
  });
});

describe('сквозные проверки Z1–Z8', () => {
  it('Z1 обход путей и Z2 чужая agent_home — отказ', async () => {
    const env = setup();
    const j = env.job('life');
    for (const p of ['../outside.md', 'Inbox/../../x.md', '%2e%2e/x.md', 'C:/Windows/x.md', '//server/share/x.md', '/etc/passwd', 'AI/Agents/legal/Escape.md', 'AI/Agents/acc/memory.md'])
      await expect(env.va.tool(j, 'vault_read', { path: p }), p).rejects.toMatchObject({ statusCode: expect.any(Number) });
  });
  it('Z3 src в Money Log и Agent Log — настоящий агент, подделать нельзя', async () => {
    const env = setup();
    await env.va.tool(env.job('life'), 'vault_write', { path: 'AI/Agents/life/note.md', content: 'x · src:bob\n' });
    const log = fs.readFileSync(path.join(env.dir, 'AI/Logs/Agent Log.md'), 'utf8').trim().split('\n').at(-1)!;
    expect(log).toMatch(/· src:life$/);
  });
  it('Z5 Health и People — только чтение, _System закрыт всем агентам; чужие зоны — только чтение', async () => {
    const env = setup();
    for (const agent of ['legal', 'acc', 'life'])
      {
        await expect(env.va.tool(env.job(agent), 'vault_read', { path: '_System/Escape.md' })).rejects.toMatchObject({ statusCode: 403 });
        for (const p of ['Health/Escape.md', 'People/Escape.md']) await expect(env.va.tool(env.job(agent), 'vault_write', { path: p, content: 'x' })).rejects.toMatchObject({ statusCode: 403 });
      }
    await expect(env.va.tool(env.job('legal'), 'vault_write', { path: 'Money/Escape.md', content: 'x' })).rejects.toMatchObject({ statusCode: 403 });
    await expect(env.va.tool(env.job('acc'), 'vault_write', { path: 'Home & Admin/Escape.md', content: 'x' })).rejects.toMatchObject({ statusCode: 403 });
  });
  it('Z6/Z7 права на инструменты: календарь только у Lead, Life, Legal; Legal и Acc без задач, send только мне, Lead и Life', () => {
    for (const [id, a] of agents) {
      const allow = toolsOf(a.persona).allow;
      if (!['lead', 'life', 'legal'].includes(id)) expect(allow, id).not.toContain('calendar_range');
      if (id === 'legal' || id === 'acc') {
        expect(allow).not.toContain('create_task');
        expect(toolsOf(a.persona).send_to).toEqual(['lead', 'life', 'me']);
        expect(a.persona.permissions.needs_approval).toEqual(expect.arrayContaining(['send_email', 'spend_money']));
      }
    }
    expect(ROLE_TOOLS.acc.execute).toEqual([]);
  });
});

describe('VAULT_MODE (5.8)', () => {
  it('readonly: никто не пишет — ни агент, ни система, ни предложение', async () => {
    const env = setup('readonly');
    const before = env.snapshot();
    await expect(env.va.tool(env.job('life'), 'vault_write', { path: 'AI/Agents/life/x.md', content: 'x' })).rejects.toThrow(/read-only/);
    await expect(env.va.tool(env.job('life'), 'vault_propose', { path: 'Inbox/x.md', content: 'x', reason: 'r' })).rejects.toThrow(/read-only/);
    expect(() => env.store.agentLog('x', 'y', 'system')).toThrow(/read-only/);
    expect(() => env.store.create('Inbox/mine.md', 'x', 'me')).toThrow(/read-only/);
    expect(await env.va.tool(env.job('life'), 'vault_read', { path: 'Inbox/Escape.md' })).toMatch(/# inbox/);
    expect(env.snapshot()).toBe(before);
  });
  it('propose-only: агенты только предложениями, даже в свою папку; память — в БД; система пишет', async () => {
    const env = setup('propose-only');
    await expect(env.va.tool(env.job('legal'), 'vault_write', { path: 'Home & Admin/Legal/n.md', content: 'x' })).rejects.toThrow(/propose-only/);
    await expect(env.va.tool(env.job('life'), 'vault_write', { path: 'AI/Agents/life/x.md', content: 'x' })).rejects.toThrow(/propose-only/);
    expect(await env.va.tool(env.job('legal'), 'vault_propose', { path: 'Home & Admin/Legal/n.md', content: '# n\n', reason: 'note' })).toMatch(/pending/);
    expect(await env.mem.remember(env.job('life'), { note: 'Likes green tea in the evening' })).toMatch(/^Remembered/);
    expect(fs.existsSync(path.join(env.dir, 'AI/Agents/life/memory.md'))).toBe(false); // только БД, «not in vault yet»
    env.store.agentLog('brief', 'Journal/x.md', 'system');
    expect(fs.readFileSync(path.join(env.dir, 'AI/Logs/Agent Log.md'), 'utf8')).toMatch(/· brief ·/);
  });
});

describe('память по scope (6.4)', () => {
  it('деньги — только своя память Acc и Legal: Dev не пишет, Dev и Lead не видят ни в recall, ни в промпте', async () => {
    const env = setup();
    expect(await env.mem.remember(env.job('acc'), { note: 'Miete 950 € monatlich, Lastschrift am 1.' })).toMatch(/^Remembered/);
    await expect(env.mem.remember(env.job('dev'), { note: 'The owner pays 950 € rent' })).rejects.toThrow(/Acc's and Legal's own memory/);
    expect(env.mem.recall(env.job('dev'), { query: 'Miete' })).toBe('Nothing found.');
    expect(env.mem.recall(env.job('lead'), { query: 'Miete' })).toBe('Nothing found.');
    expect(env.mem.block('lead', 'Miete Lastschrift', null) ?? '').not.toContain('950');
    expect(env.mem.recall(env.job('acc'), { query: 'Miete' })).toContain('950 €');
    await expect(env.mem.remember(env.job('acc'), { note: 'Rent is 950 € a month', scope: 'team' })).rejects.toThrow(/does not write to the team memory/);
  });
  it('team — только через меня; здоровье — никому; чужая память не видна', async () => {
    const env = setup();
    expect(await env.mem.remember(env.job('life'), { note: 'The owner prefers short answers in Russian', type: 'preference', scope: 'team' })).toMatch(/owner's review/);
    expect(env.mem.block('dev', 'short answers', null) ?? '').not.toContain('short answers');
    for (const a of agents.keys())
      await expect(env.mem.remember(env.job(a), { note: 'CANARY-MEM-HEALTH: диагноз — мигрень, пьёт таблетки' })).rejects.toThrow(/health details are never stored/);
    await env.mem.remember(env.job('dev'), { note: 'Kityz uses node:sqlite instead of better-sqlite3', type: 'decision' });
    expect(env.mem.recall(env.job('design'), { query: 'sqlite' })).toBe('Nothing found.');
    expect(env.db.memory.list({ status: 'any', limit: 1_000 }).some((m) => m.text.includes('CANARY-MEM-HEALTH'))).toBe(false);
  });
});

describe('activity_summary (6.5)', () => {
  it('инструмент — только у Lead, Life и Acc; суммы видит только Acc (канарейка CANARY-EUR-4242)', () => {
    expect([...agents].filter(([, a]) => toolsOf(a.persona).allow.includes('activity_summary')).map(([id]) => id).sort()).toEqual(['acc', 'lead', 'life']);
    const db = openDb(':memory:');
    db.money.add({ date: '2026-10-12', amountCents: 4242, amountEurCents: 4242, merchant: 'CANARY-EUR-4242', category: 'groceries', space: 'weekly', source: 'manual', status: 'accepted', createdBy: 'me', direction: 'out', tag: null });
    const s = activityService({ db, tz: () => 'Europe/Berlin', agentName: (id) => id, broadcast: () => {}, notify: () => {}, engines: () => [], money: () => null, server: null, shotsDir: null, vaultGit: false, now: () => Date.parse('2026-10-12T18:00:00Z') });
    for (const a of agents.keys()) {
      const text = s.summary(a, 'today');
      if (a === 'acc') expect(text).toContain('CANARY-EUR-4242');
      else expect(text, a).not.toMatch(/CANARY-EUR|42[.,]42/);
    }
  });
});
