// Сессия в папке проекта: запуск на месте, защита движка (KTD3, KTD4), статус и пуш из чистого клона (KTD5).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OrchestratorJobStart, parseOrchestratorMessage, parseRunnerMessage, type RunnerMessage } from '@kityz/core';

const { runEngine } = vi.hoisted(() => ({ runEngine: vi.fn() }));
vi.mock('@kityz/engines', () => ({ runEngine }));

import { folderPush, folderStat, integrateBranch, isPushableRemote, resolveRepo, runJob } from '../src/job.ts';

const ID = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=.git/hooks'];
const g = (cwd: string, ...args: string[]) => execFileSync('git', [...ID, ...args], { cwd, stdio: 'pipe' }).toString().trim();
const commit = (dir: string, name: string) => {
  fs.writeFileSync(path.join(dir, `${name}.txt`), `${name}\n`);
  g(dir, 'add', '.');
  g(dir, 'commit', '-qm', name);
  return g(dir, 'rev-parse', 'HEAD');
};

function setup() {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kityz-folder-')));
  const top = path.join(tmp, 'proj');
  fs.mkdirSync(top);
  g(top, 'init', '-q', '-b', 'main');
  commit(top, 'init');
  const bare = path.join(tmp, 'remote.git');
  g(tmp, 'init', '-q', '--bare', bare);
  const sent: RunnerMessage[] = [];
  const dirs = { worktreesDir: path.join(tmp, 'wt'), scratchDir: path.join(tmp, 'scratch'), runsDir: path.join(tmp, 'runs') };
  const ctx = { roots: [tmp], engines: ['claude', 'codex'] as const, ...dirs, send: (m: RunnerMessage) => sent.push(m), signal: new AbortController().signal };
  const start = (over: Record<string, unknown>) => OrchestratorJobStart.parse({ type: 'job.start', jobId: 'j1', taskId: 't1', engine: 'claude', workdir: 'folder', mode: 'edit', repoPath: top, prompt: 'x', systemPrompt: '', maxTurns: 1, ...over });
  const run = (over: Record<string, unknown> = {}) => runJob(start(over), ctx);
  const finished = () => sent.find((m) => m.type === 'job.finished');
  return { tmp, top, bare, ctx, start, run, finished };
}
const request = () => runEngine.mock.calls.at(-1)![0] as { cwd: string; mode?: string; sandbox?: unknown; protect?: { denyRead: string[]; denyWrite: string[] } };

beforeEach(() => {
  runEngine.mockReset();
  runEngine.mockResolvedValue({ status: 'done', summary: 'ok' });
});

describe('запуск в папке', () => {
  it('движок пишет файл: файл появился в самой папке, нового коммита нет', async () => {
    const { top, run, finished } = setup();
    const head = g(top, 'rev-parse', 'HEAD');
    runEngine.mockImplementation(async (o: { cwd: string }) => {
      fs.writeFileSync(path.join(o.cwd, 'made.txt'), 'x');
      return { status: 'done', summary: 'ok' };
    });
    await run();
    expect(request().cwd).toBe(top);
    expect(fs.readFileSync(path.join(top, 'made.txt'), 'utf8')).toBe('x');
    expect(g(top, 'rev-parse', 'HEAD')).toBe(head);
    expect(g(top, 'status', '--porcelain')).toBe('?? made.txt');
    expect(finished()).toMatchObject({ status: 'done' });
  });

  it('папка вне корней и папка без git — отказ, движок не запускается', async () => {
    const { tmp, run, finished } = setup();
    await run({ repoPath: path.dirname(tmp) });
    expect(finished()).toMatchObject({ status: 'failed', error: expect.stringMatching(/outside allowed roots/) });
    const b = setup();
    const plain = path.join(b.tmp, 'plain');
    fs.mkdirSync(plain);
    await b.run({ repoPath: plain });
    expect(b.finished()).toMatchObject({ status: 'failed' });
    expect(runEngine).not.toHaveBeenCalled();
  });

  it('папка без режима — отказ: без него движок идёт без защиты сессии', async () => {
    const { run, finished } = setup();
    await run({ mode: undefined });
    expect(finished()).toMatchObject({ status: 'failed', error: expect.stringMatching(/mode/) });
    expect(runEngine).not.toHaveBeenCalled();
  });

  it('Claude в папке получает песочницу в ask и edit, в plan — нет', async () => {
    const { run } = setup();
    for (const mode of ['ask', 'edit']) {
      await run({ mode });
      expect(request()).toMatchObject({ mode, sandbox: { network: [] } });
    }
    await run({ mode: 'plan' });
    expect(request().mode).toBe('plan');
    expect(request().sandbox).toBeUndefined();
  });

  it('Codex в папке — без песочницы Claude, со списками; сессия без папки — без protect', async () => {
    const { run } = setup();
    await run({ engine: 'codex' });
    expect(request().sandbox).toBeUndefined();
    expect(request().protect).toBeDefined();
    await run({ workdir: 'scratch', repoPath: undefined });
    expect(request().mode).toBe('edit');
    expect(request().protect).toBeUndefined();
  });
});

describe('списки защиты', () => {
  const claudeNames = ['config', 'config.worktree', 'info', 'worktrees', 'modules', 'commondir', path.join('objects', 'info'), path.join('refs', 'remotes'), 'packed-refs'];

  it('Claude: весь список KTD4 абсолютными путями, включая несуществующие', async () => {
    const { top, run } = setup();
    await run();
    const git = path.join(top, '.git');
    expect(request().protect!.denyWrite).toEqual([...claudeNames.map((n) => path.join(git, n)), path.join(git, 'hooks')]);
    expect(fs.existsSync(path.join(git, 'config.worktree'))).toBe(false);
  });

  it('core.hooksPath=.husky: путь .husky в списке записи у обоих движков', async () => {
    const { top, run } = setup();
    g(top, 'config', 'core.hooksPath', '.husky');
    fs.mkdirSync(path.join(top, '.husky'));
    await run();
    expect(request().protect!.denyWrite).toContain(path.join(top, '.husky'));
    await run({ engine: 'codex' });
    expect(request().protect!.denyWrite).toEqual([path.join(top, '.git'), path.join(top, '.husky')]);
  });

  it('Codex: только существующее (bwrap строгий) — вся общая папка git, хуки внутри неё отдельно не идут', async () => {
    const { top, run } = setup();
    g(top, 'config', 'core.hooksPath', '.husky'); // папки .husky нет
    await run({ engine: 'codex' });
    expect(request().protect!.denyWrite).toEqual([path.join(top, '.git')]);
  });

  it('.git-файл связанного worktree закрыт на запись', async () => {
    const { tmp, top, run } = setup();
    const wt = path.join(tmp, 'linked');
    g(top, 'worktree', 'add', '-q', '-b', 'side', wt);
    await run({ repoPath: wt });
    expect(request().protect!.denyWrite).toEqual(expect.arrayContaining([path.join(top, '.git', 'config'), path.join(wt, '.git')]));
    await run({ repoPath: wt, engine: 'codex' });
    expect(request().protect!.denyWrite).toEqual([path.join(top, '.git'), path.join(wt, '.git')]);
  });

  it('список чтения: отслеживаемый .env и игнорируемый .env.local есть, node_modules и .env.example нет', async () => {
    const { top, run } = setup();
    fs.writeFileSync(path.join(top, '.gitignore'), '.env.local\nnode_modules\n');
    fs.writeFileSync(path.join(top, '.env'), 'A=1\n');
    fs.writeFileSync(path.join(top, '.env.example'), 'A=\n');
    g(top, 'add', '.');
    g(top, 'commit', '-qm', 'env');
    fs.writeFileSync(path.join(top, '.env.local'), 'B=2\n');
    fs.mkdirSync(path.join(top, 'app', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(top, 'app', 'deep', 'id_rsa'), 'k');
    fs.mkdirSync(path.join(top, 'node_modules', 'x'), { recursive: true });
    fs.writeFileSync(path.join(top, 'node_modules', 'x', '.env'), 'C=3\n');
    await run();
    expect(request().protect!.denyRead.sort()).toEqual([path.join(top, '.env'), path.join(top, '.env.local'), path.join(top, 'app', 'deep', 'id_rsa')].sort());
  });

  it('runner.env не в списках раннера: его закрывает сам движок', async () => {
    const { run } = setup();
    await run();
    expect(request().protect!.denyRead).toEqual([]);
    await run({ engine: 'codex' });
    expect(request().protect!.denyRead).toEqual([]);
  });

  it('файлы с ключами: распространённые имена закрыты у обоих движков, похожие — нет', async () => {
    const { top, run } = setup();
    const secret = ['server.key', 'cert.PEM', 'a.p12', 'b.pfx', 'prod.tfvars', '.envrc', '.dev.vars', 'secrets.yaml', 'secrets.yml', 'secrets.json', 'service-account.json', path.join('app', 'deep', 'tls.pem')];
    fs.mkdirSync(path.join(top, 'app', 'deep'), { recursive: true });
    for (const n of [...secret, 'keys.txt', 'secrets.txt', 'my.keys', 'pem']) fs.writeFileSync(path.join(top, n), 'x');
    const want = secret.map((n) => path.join(top, n)).sort();
    await run();
    expect(request().protect!.denyRead.sort()).toEqual(want);
    await run({ engine: 'codex' });
    expect(request().protect!.denyRead.sort()).toEqual(want);
  });
});

describe('секреты в истории git', () => {
  it('Codex: отказ с числом путей и без их имён, движок не запускается; у Claude запуск идёт', async () => {
    const { top, run, finished } = setup();
    fs.mkdirSync(path.join(top, 'сек'));
    fs.writeFileSync(path.join(top, 'сек', '.env'), 'A=1\n'); // не-ASCII: без -z git берёт такой путь в кавычки
    fs.writeFileSync(path.join(top, 'notes.txt'), 'k\n');
    g(top, 'add', '.');
    g(top, 'commit', '-qm', 'add');
    g(top, 'mv', 'notes.txt', 'deploy.pem'); // переименование: без --no-renames его нет в --diff-filter=A
    g(top, 'commit', '-qm', 'rename');
    g(top, 'rm', '-qr', 'сек', 'deploy.pem'); // на диске уже нет, в истории осталось
    g(top, 'commit', '-qm', 'remove');
    await run({ engine: 'codex' });
    const f = finished() as { status: string; error: string };
    expect(f.status).toBe('failed');
    expect(f.error).toMatch(/2 path/);
    expect(f.error).toMatch(/Claude/);
    expect(f.error).not.toMatch(/deploy|\.env/);
    expect(runEngine).not.toHaveBeenCalled();
    await run();
    expect(runEngine).toHaveBeenCalledTimes(1);
  });

  it('Codex: история без секретов и репозиторий без коммитов — запуск идёт', async () => {
    const { tmp, run, finished } = setup();
    await run({ engine: 'codex' });
    expect(finished()).toMatchObject({ status: 'done' });
    const empty = path.join(tmp, 'empty');
    fs.mkdirSync(empty);
    g(empty, 'init', '-q', '-b', 'main');
    await run({ engine: 'codex', repoPath: empty });
    expect(runEngine).toHaveBeenCalledTimes(2);
  });
});

describe('подмена .git', () => {
  const replaceGit = (top: string) => {
    fs.renameSync(path.join(top, '.git'), path.join(top, '.g'));
    g(top, 'init', '-q', '-b', 'main');
  };
  const refused = async (top: string, ctx: ReturnType<typeof setup>['ctx']) => {
    expect(await folderStat({ requestId: 'r1', repoPath: top }, ctx)).toMatchObject({ ok: false, error: expect.stringMatching(/\.git .*replaced/) });
    expect(await folderPush({ requestId: 'r2', repoPath: top, branch: 'main', sha: 'a'.repeat(40), remote: 'https://h/r.git' }, ctx)).toMatchObject({ ok: false, error: expect.stringMatching(/\.git .*replaced/) });
    await expect(resolveRepo(top, ctx)).rejects.toThrow(/\.git .*replaced/);
  };

  it('.git заменён за время запуска: запуск падает, статус, пуш и resolveRepo отказывают', async () => {
    const { top, ctx, run, finished } = setup();
    runEngine.mockImplementation(async () => {
      replaceGit(top);
      return { status: 'done', summary: 'ok' };
    });
    await run();
    expect(finished()).toMatchObject({ status: 'failed', error: expect.stringMatching(/\.git .*replaced/) });
    await refused(top, ctx);
    fs.rmSync(path.join(top, '.git'), { recursive: true, force: true });
    fs.renameSync(path.join(top, '.g'), path.join(top, '.git')); // карантин держится и после возврата настоящего .git
    await expect(resolveRepo(top, ctx)).rejects.toThrow(/\.git .*replaced/);
  });

  it('git config владельца пересоздаёт файл: карантина нет', async () => {
    const { top, ctx, run, finished } = setup();
    await run();
    expect(finished()).toMatchObject({ status: 'done' });
    const config = path.join(top, '.git', 'config');
    fs.copyFileSync(config, `${config}.new`);
    fs.renameSync(`${config}.new`, config);
    expect(await folderStat({ requestId: 'r1', repoPath: top }, ctx)).toMatchObject({ ok: true });
  });

  it('.git заменён после запуска: ловит статус, дальше папка в карантине', async () => {
    const { top, ctx, run, finished } = setup();
    await run();
    expect(finished()).toMatchObject({ status: 'done' });
    expect(await folderStat({ requestId: 'r1', repoPath: top }, ctx)).toMatchObject({ ok: true });
    replaceGit(top);
    await refused(top, ctx);
  });

  it('.git заменён и запуск отменён: итог failed, а не cancelled', async () => {
    const { top, ctx, start, finished } = setup();
    const ac = new AbortController();
    runEngine.mockImplementation(async () => {
      replaceGit(top);
      ac.abort();
      return { status: 'cancelled' };
    });
    await runJob(start({}), { ...ctx, signal: ac.signal });
    expect(finished()).toMatchObject({ status: 'failed', error: expect.stringMatching(/\.git .*replaced/) });
  });
});

describe('статус папки', () => {
  it('ветка, вершина, адрес, коммиты и diff к upstream', async () => {
    const { top, bare, ctx } = setup();
    g(top, 'remote', 'add', 'origin', bare);
    g(top, 'push', '-q', '-u', 'origin', 'main');
    const sha = commit(top, 'two');
    const r = await folderStat({ requestId: 'r1', repoPath: top }, ctx);
    expect(r).toMatchObject({ type: 'folder.stat', requestId: 'r1', ok: true, branch: 'main', sha, remote: bare, commits: 1, stat: expect.stringContaining('two.txt') });
    expect(r).not.toHaveProperty('stat', expect.stringContaining('init.txt'));
    expect(parseRunnerMessage(JSON.stringify(r)).ok).toBe(true);
  });

  it('без upstream считает все коммиты ветки', async () => {
    const { top, ctx } = setup();
    commit(top, 'two');
    const r = await folderStat({ requestId: 'r1', repoPath: top }, ctx);
    expect(r).toMatchObject({ ok: true, branch: 'main', commits: 2, stat: expect.stringContaining('init.txt') });
  });

  it('отсоединённый HEAD — отказ', async () => {
    const { top, ctx } = setup();
    g(top, 'checkout', '-q', '--detach');
    expect(await folderStat({ requestId: 'r1', repoPath: top }, ctx)).toMatchObject({ type: 'folder.stat', requestId: 'r1', ok: false, error: expect.stringMatching(/detached/i) });
  });
});

describe('пуш папки', () => {
  const card = async (top: string, ctx: ReturnType<typeof setup>['ctx']) => {
    const r = await folderStat({ requestId: 'r1', repoPath: top }, ctx);
    if (r.type !== 'folder.stat' || !r.ok) throw new Error(JSON.stringify(r));
    return { requestId: 'r2', repoPath: top, branch: r.branch!, sha: r.sha!, remote: r.remote! };
  };

  it('уходит коммит с карточки, сделанный после неё — нет; pre-push папки не исполняется; клон удалён', async () => {
    const { tmp, top, bare, ctx } = setup();
    g(top, 'remote', 'add', 'origin', bare);
    const mark = path.join(tmp, 'mark');
    fs.writeFileSync(path.join(top, '.git', 'hooks', 'pre-push'), `#!/bin/sh\necho hook > '${mark.replace(/\\/g, '/')}'\n`, { mode: 0o755 });
    g(top, 'push', '-q', 'origin', 'HEAD:refs/heads/control'); // контроль: обычный git этот хук исполняет
    expect(fs.existsSync(mark)).toBe(true);
    fs.rmSync(mark);

    const c = await card(top, ctx);
    const later = commit(top, 'later');
    const r = await folderPush(c, { ...ctx, allowFileRemote: true });
    expect(r).toEqual({ type: 'folder.pushed', requestId: 'r2', ok: true });
    expect(parseRunnerMessage(JSON.stringify(r)).ok).toBe(true);
    expect(g(bare, 'rev-parse', 'refs/heads/main')).toBe(c.sha);
    expect(later).not.toBe(c.sha);
    expect(() => g(bare, 'cat-file', '-e', later)).toThrow();
    expect(fs.existsSync(mark)).toBe(false);
    expect(fs.readdirSync(ctx.scratchDir)).toEqual([]);
  });

  it('файловый адрес без опции теста — отказ, в удалённый репозиторий ничего не уходит', async () => {
    const { top, bare, ctx } = setup();
    g(top, 'remote', 'add', 'origin', bare);
    const r = await folderPush(await card(top, ctx), ctx);
    expect(r).toMatchObject({ type: 'folder.pushed', requestId: 'r2', ok: false, error: expect.stringMatching(/not allowed/) });
    expect(g(bare, 'for-each-ref')).toBe('');
  });

  it('отказ, пока в папке идёт запуск сессии; после него пуш проходит', async () => {
    const { top, bare, ctx, run } = setup();
    g(top, 'remote', 'add', 'origin', bare);
    const c = await card(top, ctx);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    runEngine.mockImplementation(async () => {
      await gate;
      return { status: 'done', summary: 'ok' };
    });
    const job = run();
    await vi.waitFor(() => expect(runEngine).toHaveBeenCalled());
    expect(await folderPush(c, { ...ctx, allowFileRemote: true })).toMatchObject({ ok: false, error: expect.stringMatching(/run is active/) });
    release();
    await job;
    expect(await folderPush(c, { ...ctx, allowFileRemote: true })).toMatchObject({ ok: true });
  });

  it('проверка адреса: https, ssh и user@host:path проходят; file, локальный путь и ext — нет', () => {
    for (const ok of ['https://github.com/o/r.git', 'ssh://git@github.com/o/r.git', 'git@github.com:o/r.git']) expect(isPushableRemote(ok), ok).toBe(true);
    for (const bad of ['file:///x', '/srv/x.git', 'C:\\x\\y', '../y', 'ext::sh -c id', 'http://h/r.git', '-oProxyCommand=id@h:r', 'origin']) expect(isPushableRemote(bad), bad).toBe(false);
  });

  it('кадры протокола: folder.stat и folder.push с полной формой, SHA — только полный hex', () => {
    expect(parseOrchestratorMessage(JSON.stringify({ type: 'folder.stat', requestId: 'r1', repoPath: '/srv/app' })).ok).toBe(true);
    const push = { type: 'folder.push', requestId: 'r1', repoPath: '/srv/app', branch: 'feat/x', sha: 'a'.repeat(40), remote: 'git@github.com:o/r.git' };
    expect(parseOrchestratorMessage(JSON.stringify(push)).ok).toBe(true);
    expect(parseOrchestratorMessage(JSON.stringify({ ...push, sha: 'main' })).ok).toBe(false);
  });
});

describe('готовая ветка в dev', () => {
  const branch = 'kityz/t-1';
  function repo(withDev = true) {
    const { tmp, top, bare, ctx } = setup();
    g(top, 'remote', 'add', 'origin', bare);
    g(top, 'push', '-q', 'origin', 'main');
    if (withDev) g(top, 'push', '-q', 'origin', 'main:refs/heads/dev');
    const c2 = { roots: [tmp], scratchDir: ctx.scratchDir, allowFileRemote: true };
    g(top, 'switch', '-q', '-c', branch);
    const sha = commit(top, 'task');
    g(top, 'switch', '-q', 'main');
    const at = (ref: string) => g(bare, 'rev-parse', `refs/heads/${ref}`);
    const land = (c: typeof c2 = c2) => integrateBranch({ jobId: 'j1', repoPath: top, branch }, c);
    return { tmp, top, bare, sha, at, land };
  }
  // dev на origin уходит вперёд своим коммитом с файлом name
  function advance(top: string, name: string, text = 'other\n') {
    g(top, 'switch', '-q', '--detach', 'origin/main');
    fs.writeFileSync(path.join(top, name), text);
    g(top, 'add', '.');
    g(top, 'commit', '-qm', 'on dev');
    g(top, 'push', '-q', 'origin', 'HEAD:refs/heads/dev');
    g(top, 'switch', '-q', 'main');
  }

  it('fast-forward: dev = коммит задачи, main и ветка задачи на origin не появляются; кадр проходит схему', async () => {
    const { bare, sha, at, land } = repo();
    const main = at('main');
    const r = await land();
    expect(r).toMatchObject({ type: 'branch.integrated', ok: true, branch, sha: sha.slice(0, 12) });
    expect(parseRunnerMessage(JSON.stringify(r)).ok).toBe(true);
    expect(at('dev')).toBe(sha);
    expect(at('main')).toBe(main);
    expect(g(bare, 'for-each-ref', '--format=%(refname)').split('\n').sort()).toEqual(['refs/heads/dev', 'refs/heads/main']);
  });

  it('dev ушёл вперёд: слияние, оба коммита в dev; main не тронут', async () => {
    const { top, sha, at, land } = repo();
    const main = at('main');
    advance(top, 'dev.txt');
    expect(await land()).toMatchObject({ ok: true });
    expect(g(top, 'fetch', '-q', 'origin') || g(top, 'merge-base', '--is-ancestor', sha, 'origin/dev')).toBe('');
    expect(at('main')).toBe(main);
  });

  it('конфликт: ok:false, dev на origin не изменился', async () => {
    const { top, at, land } = repo();
    advance(top, 'task.txt', 'conflicting\n');
    const before = at('dev');
    expect(await land()).toMatchObject({ ok: false, error: expect.stringMatching(/merge conflict with dev/) });
    expect(at('dev')).toBe(before);
  });

  it('нет dev на origin — skipped, на origin ничего нового', async () => {
    const { bare, land } = repo(false);
    expect(await land()).toMatchObject({ ok: true, skipped: true });
    expect(g(bare, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/main');
  });

  it('локальный путь как origin без разрешения file — skipped', async () => {
    const { tmp, at, land } = repo();
    const before = at('dev');
    expect(await land({ roots: [tmp], scratchDir: path.join(tmp, 'scratch'), allowFileRemote: false })).toMatchObject({ skipped: true });
    expect(at('dev')).toBe(before);
  });
});
