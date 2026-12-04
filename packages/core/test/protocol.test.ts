import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, parseOrchestratorMessage, parseRunnerMessage } from '../src/protocol.ts';
import { EntityId } from '../src/ids.ts';

const hello = {
  type: 'hello',
  protocol: PROTOCOL_VERSION,
  machineId: 'home-pc',
  name: 'Домашний ПК',
  platform: 'win32',
  roots: ['C:\\work'],
  engines: ['claude', 'codex'],
};

describe('parseRunnerMessage', () => {
  it('принимает корректный hello', () => {
    const r = parseRunnerMessage(JSON.stringify(hello));
    expect(r.ok).toBe(true);
  });
  it('отбрасывает битый JSON, неизвестный тип и лишние поля', () => {
    expect(parseRunnerMessage('{nope').ok).toBe(false);
    expect(parseRunnerMessage(JSON.stringify({ type: 'shell', cmd: 'rm -rf /' })).ok).toBe(false);
    expect(parseRunnerMessage(JSON.stringify({ ...hello, admin: true })).ok).toBe(false);
  });
  it('отбрасывает hello без корней или с чужой версией протокола', () => {
    expect(parseRunnerMessage(JSON.stringify({ ...hello, roots: [] })).ok).toBe(false);
    expect(parseRunnerMessage(JSON.stringify({ ...hello, protocol: 2 })).ok).toBe(false);
  });
  it('проверяет событие внутри job.event', () => {
    const base = { type: 'job.event', jobId: 'j1', seq: 0, at: '2026-09-30T12:00:00+02:00' };
    expect(parseRunnerMessage(JSON.stringify({ ...base, event: { type: 'editing', path: 'a.ts' } })).ok).toBe(true);
    expect(parseRunnerMessage(JSON.stringify({ ...base, event: { type: 'dancing' } })).ok).toBe(false);
  });
});

describe('parseOrchestratorMessage', () => {
  it('принимает job.start и отбрасывает job.start без промпта', () => {
    const start = {
      type: 'job.start',
      jobId: 'j1',
      taskId: 't1',
      engine: 'claude',
      repoPath: 'C:\\work\\crew-sandbox',
      branch: 'kityz/t1-add-a-test',
      prompt: 'Add a test for sum()',
      systemPrompt: 'You are Dev.',
      maxTurns: 40,
    };
    expect(parseOrchestratorMessage(JSON.stringify(start)).ok).toBe(true);
    expect(parseOrchestratorMessage(JSON.stringify({ ...start, prompt: '' })).ok).toBe(false);
    expect(parseOrchestratorMessage(JSON.stringify({ ...start, branch: undefined })).ok).toBe(false); // worktree без ветки
    expect(parseOrchestratorMessage(JSON.stringify({ ...start, branch: 'kityz/../main' })).ok).toBe(false);
    expect(parseOrchestratorMessage(JSON.stringify({ ...start, branch: 'main' })).ok).toBe(false);
    const { repoPath: _, ...noRepo } = start;
    expect(parseOrchestratorMessage(JSON.stringify(noRepo)).ok).toBe(false); // worktree без repoPath
    const scratch = parseOrchestratorMessage(JSON.stringify({ ...noRepo, workdir: 'scratch', access: 'read' }));
    expect(scratch.ok && scratch.value).toMatchObject({ workdir: 'scratch', access: 'read' });
    const defaults = parseOrchestratorMessage(JSON.stringify(start));
    expect(defaults.ok && defaults.value).toMatchObject({ workdir: 'worktree', access: 'write' });
    expect(parseOrchestratorMessage(JSON.stringify({ ...start, engine: 'gpt' })).ok).toBe(false);
  });
});

describe('EntityId', () => {
  it('пропускает UUID и отбрасывает то, что опасно класть в путь или имя ветки', () => {
    expect(EntityId.safeParse('fe16d7e9-49d6-4962-9d22-97da4e12ab36').success).toBe(true);
    for (const bad of ['', '../../etc', 'a/b', 'a\b', 'a b', 'x'.repeat(65), '..']) {
      expect(EntityId.safeParse(bad).success, bad).toBe(false);
    }
  });
});
