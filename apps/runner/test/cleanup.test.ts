// Уборка (шаг 3.8): dry-run ничего не трогает; ветка — только своя и не изменённая; выгруженная — остаётся.
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanup } from '../src/cleanup.ts';

describe('cleanup', () => {
  it('dry-run, изменённая и выгруженная ветки остаются; своя неизменённая — удаляется', async () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kityz-clean-')));
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo);
    const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo }).toString().trim();
    g('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'a'), 'a');
    g('add', '-A');
    g('commit', '-qm', 'init');
    const sha = g('rev-parse', 'HEAD');
    for (const b of ['kityz/a-1', 'kityz/b-2', 'kityz/c-3']) g('branch', b);
    g('commit', '-q', '--allow-empty', '-m', 'mine'); // main ушёл вперёд — неважно
    g('update-ref', 'refs/heads/kityz/b-2', 'HEAD'); // b-2 изменили после агента
    g('checkout', '-q', 'kityz/c-3'); // c-3 выгружена
    const cfg = { roots: [tmp], worktreesDir: path.join(tmp, 'wt'), scratchDir: path.join(tmp, 'scratch') };
    const branches = ['kityz/a-1', 'kityz/b-2', 'kityz/c-3'].map((branch) => ({ repoPath: repo, branch, sha: sha.slice(0, 7) }));

    const dry = await cleanup({ type: 'cleanup', requestId: 'r', dryRun: true, workspaces: [], branches }, cfg);
    expect(g('branch', '--list', 'kityz/*').split('\n')).toHaveLength(3);
    expect(dry).toMatchObject({ results: [{ ok: true }, { ok: false, error: expect.stringMatching(/moved/) }, { ok: false, error: expect.stringMatching(/checked out/) }] });

    await cleanup({ type: 'cleanup', requestId: 'r', dryRun: false, workspaces: [], branches }, cfg);
    expect(g('branch', '--list', 'kityz/*').replace(/[* ]/g, '').split('\n')).toEqual(['kityz/b-2', 'kityz/c-3']);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  });
});
