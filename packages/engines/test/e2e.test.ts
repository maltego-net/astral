// Настоящие claude и codex в копии crew-sandbox. Тратит лимиты подписок, поэтому только по запросу:
//   KITYZ_E2E=1 npx vitest run e2e
// SANDBOX — путь к песочнице (по умолчанию ../crew-sandbox рядом с kityz).
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentEvent, EngineId } from '@kityz/core';
import { runEngine } from '../src/index.ts';

const SANDBOX = process.env.SANDBOX ?? fileURLToPath(new URL('../../../../crew-sandbox', import.meta.url));

describe.skipIf(!process.env.KITYZ_E2E)('e2e: настоящие CLI в копии песочницы', () => {
  it.each<[EngineId, string | undefined]>([
    ['claude', 'sonnet'],
    ['codex', undefined],
  ])('%s: добавляет тест для average(), тесты проходят', { timeout: 600_000 }, async (engine, model) => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kityz-e2e-')));
    const cwd = path.join(tmp, 'repo');
    try {
      execFileSync('git', ['clone', '-q', SANDBOX, cwd]);
      const events: AgentEvent[] = [];
      const o = await runEngine({
        engine,
        cwd,
        model,
        prompt: 'Add a test for average() to test/math.test.js (normal case only, do not change src). Then run npm test.',
        systemPrompt: 'You are Kevin, a calm developer who loves tests. Keep changes minimal.',
        maxTurns: 15,
        signal: AbortSignal.timeout(540_000),
        logDir: path.join(tmp, 'logs'),
        onEvent: (e) => events.push(e),
      });
      expect(o, JSON.stringify(o)).toMatchObject({ status: 'done' });
      expect(o.sessionId).toBeTruthy();
      expect(events[0]?.type).toBe('started');
      expect(execFileSync('git', ['diff', '--stat'], { cwd }).toString()).toMatch(/test\/math\.test\.js/);
      expect(() => execFileSync('npm', ['test'], { cwd, shell: process.platform === 'win32', stdio: 'pipe' })).not.toThrow();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
