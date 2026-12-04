// Git раннера в рабочей копии агента (аудит 2026-11, F1). Агент пишет в worktree / свой клон что угодно — .git-файл,
// .git/config (core.fsmonitor), хуки, — а status / add / commit делает раннер вне песочницы движка. Контроль: обычный
// git это исполняет; git раннера (worktreeGit + gitIn, cloneGit) — нет, а хук владельца по-прежнему работает.
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cloneGit, gitIn, worktreeGit } from '../src/job.ts';

const posix = process.platform !== 'win32'; // хуки и fsmonitor — shell-скрипты
const ID = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
const g = (cwd: string, ...args: string[]) => execFileSync('git', [...ID, ...args], { cwd, stdio: 'pipe' }).toString().trim();
const signal = () => AbortSignal.timeout(30_000);

function setup() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kityz-git-trust-')));
  const mark = path.join(tmp, 'mark');
  const repo = (dir: string) => {
    fs.mkdirSync(dir, { recursive: true });
    g(dir, 'init', '-q');
    fs.writeFileSync(path.join(dir, 'README.md'), '# t\n');
    g(dir, 'add', '.');
    g(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'init');
    return dir;
  };
  /** Исполняемый «чужой код»: дописывает своё имя в метку. */
  const script = (name: string) => {
    const f = path.join(tmp, name);
    fs.writeFileSync(f, `#!/bin/sh\necho ${name} >> '${mark}'\nexit 1\n`, { mode: 0o755 });
    return f;
  };
  const ran = () => (fs.existsSync(mark) ? fs.readFileSync(mark, 'utf8').trim().split('\n') : []);
  return { tmp, mark, repo, script, ran };
}

describe.skipIf(!posix)('git раннера в рабочей копии агента', () => {
  it('worktree: агент подменил .git-файл на свой gitdir с core.fsmonitor → git раннера берёт служебную папку из репо владельца', async () => {
    const { tmp, mark, repo, script, ran } = setup();
    const top = repo(path.join(tmp, 'top'));
    const wt = path.join(tmp, 'wt');
    g(top, '-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '-q', '-b', 'kityz/t', wt);
    // «агент»: свой репо с fsmonitor-командой и .git-файл worktree, указывающий на него
    const evil = repo(path.join(wt, '.evil'));
    g(evil, 'config', 'core.fsmonitor', script('fsmonitor'));
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(evil, '.git')}\n`);
    fs.writeFileSync(path.join(wt, 'work.txt'), 'agent work\n');

    execFileSync('git', ['status', '--porcelain'], { cwd: wt, stdio: 'pipe' }); // контроль: обычный git её исполняет
    expect(ran()).toContain('fsmonitor');
    fs.rmSync(mark);

    const w = await worktreeGit(top, wt, signal());
    expect(w.gitDir).toBe(path.join(top, '.git', 'worktrees', 'wt'));
    await gitIn(w, ['status', '--porcelain'], signal());
    await gitIn(w, ['add', '-A', '--', 'work.txt'], signal());
    await gitIn(w, [...ID, 'commit', '-qm', 'agent work'], signal());
    expect(ran()).toEqual([]);
    expect(g(top, 'log', '--format=%s', 'kityz/t')).toBe('agent work\ninit'); // коммит — в настоящую ветку задачи
    await expect(worktreeGit(top, path.join(tmp, 'top'), signal())).rejects.toThrow(/not a registered worktree/);
  });

  it('worktree: относительный core.hooksPath — у git раннера хук владельца из основного checkout (gitleaks работает), правленая агентом копия не исполняется', async () => {
    const { tmp, mark, repo, script, ran } = setup();
    const top = repo(path.join(tmp, 'top'));
    fs.mkdirSync(path.join(top, '.githooks'));
    fs.writeFileSync(path.join(top, '.githooks', 'pre-commit'), fs.readFileSync(script('owner'), 'utf8').replace('exit 1', 'exit 0'), { mode: 0o755 });
    g(top, 'add', '.githooks');
    g(top, '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'hooks');
    g(top, 'config', 'core.hooksPath', '.githooks');
    const wt = path.join(tmp, 'wt');
    g(top, '-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '-q', '-b', 'kityz/t', wt);
    // «агент» правит отслеживаемый хук в своём worktree
    fs.copyFileSync(script('agent'), path.join(wt, '.githooks', 'pre-commit'));
    fs.writeFileSync(path.join(wt, 'work.txt'), 'agent work\n');

    // контроль: обычный git в worktree исполняет копию агента (она «отклоняет» коммит)
    expect(() => execFileSync('git', [...ID, 'commit', '-q', '--allow-empty', '-m', 'control'], { cwd: wt, stdio: 'pipe' })).toThrow();
    expect(ran()).toEqual(['agent']);
    fs.rmSync(mark);

    const w = await worktreeGit(top, wt, signal());
    expect(w.hooks).toBe(path.join(top, '.githooks'));
    await gitIn(w, ['add', '-A', '--', 'work.txt'], signal());
    await gitIn(w, [...ID, 'commit', '-qm', 'agent work'], signal());
    expect(ran()).toEqual(['owner']);
  });

  it('клон агента (WSL): fsmonitor из .git/config и pre-commit в .git/hooks — обычный git их исполняет, cloneGit нет', async () => {
    const { tmp, mark, repo, script, ran } = setup();
    const clone = repo(path.join(tmp, 'clone'));
    g(clone, 'config', 'core.fsmonitor', script('fsmonitor'));
    fs.copyFileSync(script('hook'), path.join(clone, '.git', 'hooks', 'pre-commit'));
    fs.writeFileSync(path.join(clone, 'work.txt'), 'agent work\n');

    execFileSync('git', ['status', '--porcelain'], { cwd: clone, stdio: 'pipe' }); // контроль
    expect(() => execFileSync('git', [...ID, 'commit', '-q', '--allow-empty', '-m', 'control'], { cwd: clone, stdio: 'pipe' })).toThrow(); // хук «отклонил»
    expect(ran()).toEqual(expect.arrayContaining(['fsmonitor', 'hook']));
    fs.rmSync(mark);

    const run = cloneGit(clone);
    await run(['status', '--porcelain'], signal());
    await run(['add', '-A'], signal());
    await run([...ID, 'commit', '-qm', 'agent work'], signal());
    expect(ran()).toEqual([]);
    expect(g(clone, 'log', '-1', '--format=%s')).toBe('agent work');
  });
});
