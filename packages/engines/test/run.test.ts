// runEngine против поддельного CLI, который проигрывает записанный вывод: процесс, stdin, логи, окружение, отмена.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentEvent, EngineId } from '@kityz/core';
import { ENGINES, runEngine, type RunEngineOptions } from '../src/index.ts';

const FAKE = fileURLToPath(new URL('./fake-cli.mjs', import.meta.url));
const FIXTURE = (name: string) => fileURLToPath(new URL(`./fixtures/${name}.jsonl`, import.meta.url));

/** Ожидаемые события: та же фикстура через парсер напрямую. */
const replay = (engine: EngineId, name: string, cwd: string) => {
  const p = ENGINES[engine].parser(cwd);
  return fs.readFileSync(FIXTURE(name), 'utf8').split('\n').filter(Boolean).flatMap((l) => p.line(JSON.parse(l)));
};

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kityz-engines-'));
});
afterEach(() => {
  delete process.env.FAKE_CLI_DUMP;
  delete process.env.FAKE_CLI_STDERR;
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

/** Запуск с поддельным CLI: `node fake-cli.mjs <fixture> <delay> <code>`. */
function fake(engine: EngineId, fixture: string, over: Partial<RunEngineOptions> & { delay?: number; code?: number } = {}) {
  const events: AgentEvent[] = [];
  const { delay = 0, code = 0, ...rest } = over;
  const run = runEngine({
    engine,
    cwd: tmp,
    prompt: 'Add median()',
    systemPrompt: 'You are Kevin.',
    maxTurns: 40,
    signal: new AbortController().signal,
    logDir: path.join(tmp, 'logs'),
    onEvent: (e) => events.push(e),
    bin: { file: process.execPath, args: [FAKE, fixture, String(delay), String(code)] },
    ...rest,
  });
  return { run, events };
}

describe('runEngine', () => {
  it('промпт через stdin, аргументы движка, события и сырой лог; токены и переменные родительской сессии не передаются', async () => {
    const dump = path.join(tmp, 'dump.json');
    process.env.FAKE_CLI_DUMP = dump;
    process.env.RUNNER_TOKEN = 'secret-token';
    process.env.CLAUDE_CODE_MESSAGING_TOKEN = 'parent-session';
    try {
      const { run, events } = fake('claude', FIXTURE('claude-success'));
      const outcome = await run;
      expect(outcome.status).toBe('done');
      expect(events).toEqual(replay('claude', 'claude-success', tmp)); // процесс ничего не теряет и не добавляет

      const got = JSON.parse(fs.readFileSync(dump, 'utf8'));
      expect(got.stdin).toBe('Add median()');
      expect(got.args).toEqual(expect.arrayContaining(['--append-system-prompt', 'You are Kevin.', '--max-turns', '40']));
      expect(got.env).not.toContain('RUNNER_TOKEN');
      expect(got.env).not.toContain('CLAUDE_CODE_MESSAGING_TOKEN');
      expect(got.env.map((k: string) => k.toUpperCase())).toContain('PATH');

      expect(fs.readFileSync(path.join(tmp, 'logs', 'claude.stdout.jsonl'), 'utf8')).toBe(fs.readFileSync(FIXTURE('claude-success'), 'utf8'));
    } finally {
      delete process.env.RUNNER_TOKEN;
      delete process.env.CLAUDE_CODE_MESSAGING_TOKEN;
    }
  });

  it('ошибка CLI: stderr попадает в итог и в сырой лог, событие error отправлено один раз', async () => {
    process.env.FAKE_CLI_STDERR = '[claude-code:unrecognized_model] {"model":"no-such-model"}';
    const { run, events } = fake('claude', FIXTURE('claude-bad-model'), { code: 1 });
    const outcome = await run;
    expect(outcome).toMatchObject({ status: 'failed', error: expect.stringMatching(/API error 404[\s\S]*--- stderr ---[\s\S]*unrecognized_model/) });
    expect(events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(fs.readFileSync(path.join(tmp, 'logs', 'claude.stderr.log'), 'utf8')).toMatch(/unrecognized_model/);
  });

  it('процесс вышел без итога → failed и событие error', async () => {
    const empty = path.join(tmp, 'empty.jsonl');
    fs.writeFileSync(empty, '');
    const { run, events } = fake('codex', empty, { code: 2 });
    expect(await run).toMatchObject({ status: 'failed', error: expect.stringMatching(/code 2/) });
    expect(events.map((e) => e.type)).toEqual(['error']);
  });

  it('отмена посреди работы → cancelled; остановлен и CLI, и его дочерний процесс', async () => {
    const dump = path.join(tmp, 'dump.json');
    process.env.FAKE_CLI_DUMP = dump;
    process.env.FAKE_CLI_CHILD = '1';
    try {
      const ctl = new AbortController();
      const { run, events } = fake('claude', FIXTURE('claude-success'), { delay: 400, signal: ctl.signal });
      await expect.poll(() => events.length).toBeGreaterThanOrEqual(1);
      const { childPid } = JSON.parse(fs.readFileSync(dump, 'utf8'));
      expect(alive(childPid)).toBe(true);
      const t = Date.now();
      ctl.abort();
      expect(await run).toMatchObject({ status: 'cancelled' });
      expect(Date.now() - t).toBeLessThan(2_000);
      expect(events.length).toBeLessThan(6);
      await expect.poll(() => alive(childPid), { timeout: 3_000 }).toBe(false);
    } finally {
      delete process.env.FAKE_CLI_CHILD;
    }
  });

  it('дольше timeoutMs → остановлен, failed «timed out»', async () => {
    const { run, events } = fake('claude', FIXTURE('claude-success'), { delay: 300, timeoutMs: 400 });
    expect(await run).toMatchObject({ status: 'failed', error: expect.stringMatching(/timed out/) });
    expect(events.at(-1)?.type).toBe('error');
  });

  it('упёрлись в лимит подписки: текст в stderr → status limit, resetAt, limit_reached и хвост вывода', async () => {
    process.env.FAKE_CLI_STDERR = "ERROR: You've hit your usage limit. Try again in 2 hours 30 minutes.";
    const empty = path.join(tmp, 'empty.jsonl');
    fs.writeFileSync(empty, '{"type":"thread.started","thread_id":"t1"}\n{"type":"turn.started"}\n');
    const t = Date.now();
    const { run, events } = fake('codex', empty, { code: 1 });
    const o = await run;
    expect(o).toMatchObject({ status: 'limit', exitCode: 1, sessionId: 't1' });
    expect(Date.parse(o.resetAt!) - t).toBeGreaterThanOrEqual(150 * 60_000 - 5_000);
    expect(o.rawTail).toMatch(/thread\.started[\s\S]*--- stderr ---[\s\S]*usage limit/);
    expect(events.at(-1)).toEqual({ type: 'limit_reached', resetAt: o.resetAt });
  });

  it('codex без своего лимита: больше maxTurns вызовов → раннер останавливает его, failed', async () => {
    const { run, events } = fake('codex', FIXTURE('codex-success'), { maxTurns: 1, delay: 50 });
    expect(await run).toMatchObject({ status: 'failed', error: expect.stringMatching(/max turns exceeded \(1\)/) });
    expect(events.at(-1)?.type).toBe('error');
    expect(events.map((e) => e.type)).not.toContain('done');
  });

  it('CLI не найден → failed, без исключения', async () => {
    const { run } = fake('claude', FIXTURE('claude-success'), { bin: { file: path.join(tmp, 'no-such-cli.exe'), args: [] } });
    expect(await run).toMatchObject({ status: 'failed', error: expect.stringMatching(/cannot start claude/) });
  });
});
