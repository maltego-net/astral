// publish-public (6.6) на фикстур-репо: только git archive, denylist сильнее allowlist, .env никогда, подмены,
// каждая находка — стоп и --target не тронут, нет blocklist — отказ, без изменений — без коммита, target = этот репо — отказ.
import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error — .mjs без типов
import { buildTree, checkTarget, commitRelease, globToRegExp, manifestDiff, runScanners, selectFiles } from '../publish-public.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const has = (cmd: string) => !spawnSync(cmd, ['--version'], { stdio: 'ignore' }).error;
const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, encoding: 'utf8' }).trim();
const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const write = (root: string, files: Record<string, string | Buffer>) => {
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), c);
  }
};

function fixtureRepo() {
  const repo = tmp('kityz-pubsrc-');
  git(repo, 'init', '-q');
  write(repo, {
    'package.json': '{"name":"x","version":"1.2.3","private":true}',
    'config/public.allowlist': 'src/**\ndocs/**\nconfig/*.yaml\nconfig/public.*\n.env*\nREADME.public.md\npackage.json\n',
    'config/public.denylist': 'docs/private/**\n**/.env\n**/.env.*\n!.env.example\n',
    'config/public.overrides': 'README.public.md -> README.md\n',
    'config/scan-generic.yaml': fs.readFileSync(path.join(ROOT, 'config/scan-generic.yaml')),
    'config/scan-exceptions.yaml': 'exceptions: []\n',
    'src/ok.ts': 'export const ok = 1;\n',
    'docs/public.md': '# public\n',
    'docs/private/notes.md': '# mine\n',
    '.env': 'APP_TOKEN=x\n',
    '.env.local': 'X=1\n',
    '.env.example': '# APP_TOKEN=\n',
    'README.public.md': '# Public readme\n',
  });
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  write(repo, { 'src/uncommitted.ts': 'nope\n' });
  return repo;
}

describe('publish-public', () => {
  it('glob и фильтр: denylist сильнее allowlist, ! — исключение', () => {
    expect(globToRegExp('docs/{A,B}.md').test('docs/B.md')).toBe(true);
    expect(globToRegExp('**/.env').test('.env')).toBe(true);
    expect(globToRegExp('**/.env').test('apps/x/.env')).toBe(true);
    expect(globToRegExp('apps/**').test('apps/a/b.ts')).toBe(true);
    expect(globToRegExp('config/*.yaml').test('config/x/y.yaml')).toBe(false);
    expect(selectFiles(['a/x', 'a/secret/y', '.env', '.env.example'], ['a/**', '.env*'], ['a/secret/**', '**/.env', '**/.env.*', '!.env.example'])).toEqual(['a/x', '.env.example']);
  });

  it('дерево только из git archive: незакоммиченного, denylist и .env нет; подмены работают', () => {
    const t = buildTree('HEAD', fixtureRepo());
    try {
      const files = fs.readdirSync(t.dir, { recursive: true, encoding: 'utf8' }).map((f) => f.replaceAll('\\', '/')).sort();
      expect(files).toContain('src/ok.ts');
      expect(files).toContain('.env.example');
      expect(fs.readFileSync(path.join(t.dir, 'README.md'), 'utf8')).toBe('# Public readme\n');
      for (const f of ['src/uncommitted.ts', 'docs/private/notes.md', '.env', '.env.local', 'README.public.md']) expect(files, f).not.toContain(f);
    } finally {
      t.cleanup();
    }
  });

  it('каждый сканер находит своё; нет личного списка — отказ', { timeout: 60_000 }, () => {
    const dir = path.join(tmp('kityz-pubscan-'), 'public');
    const png = (() => {
      const chunk = (type: string, data: Buffer) => {
        const b = Buffer.alloc(12 + data.length);
        b.writeUInt32BE(data.length, 0);
        b.write(type, 4, 'latin1');
        data.copy(b, 8);
        return b;
      };
      return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', Buffer.alloc(13)), chunk('eXIf', Buffer.from('MM\0*GPS')), chunk('IEND', Buffer.alloc(0))]);
    })();
    write(dir, {
      'config/scan-generic.yaml': fs.readFileSync(path.join(ROOT, 'config/scan-generic.yaml')),
      'config/scan-exceptions.yaml': 'exceptions: []\n',
      // ключ собирается при запуске: в исходнике теста целого ключа нет (иначе сработает pre-commit gitleaks)
      'aws.ts': `aws_access_key_id = ${'AKIA' + 'Q7KZ2M5T' + 'XW3VLR4P'}\naws_secret_access_key = ${'h3Kd9Qm2' + 'Zx7Lp4Vb' + 'N8tR1sWy' + 'C6fG0jEu' + 'A5oPqXcV'}\n`,
      'net.md': 'server at 100.90.1.1\n',
      'path.md': 'see C:\\Users\\alex\\x\n',
      'bank.md': 'IBAN DE89 3704 0044 0532 0130 00\n',
      'phone.md': 'call +49 151 23456789\n',
      'name.md': 'by Shevchenko\n',
      'photo.png': png,
    });
    const bl = path.join(path.dirname(dir), 'bl.txt');
    fs.writeFileSync(bl, 'Shevchenko\n');
    const found = (runScanners(dir, { blocklist: bl, allowMissingTools: true }) as string[]).join('\n');
    for (const re of [/ipv4/, /abs-path-windows/, /iban/, /phone/, /blocklist#1/, /media-meta.*eXIf/]) expect(found).toMatch(re);
    if (has('gitleaks')) expect(found).toMatch(/gitleaks: aws\.ts/);
    expect((runScanners(dir, { blocklist: path.join(dir, 'missing.txt'), allowMissingTools: true }) as string[]).join('\n')).toMatch(/no personal blocklist/);
  });

  it('CLI: находка → выход ≠ 0, --target не изменён; target = этот репо или его worktree — отказ', () => {
    const repo = fixtureRepo();
    write(repo, { 'docs/leak.md': 'host 100.90.1.1\n' });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'leak');
    const target = tmp('kityz-pubtgt-');
    git(target, 'init', '-q');
    write(target, { 'old.txt': 'old\n' });
    git(target, 'add', '-A');
    git(target, 'commit', '-q', '-m', 'old');
    const head = git(target, 'rev-parse', 'HEAD');
    const bl = path.join(target, '..', `bl-${path.basename(target)}.txt`);
    fs.writeFileSync(bl, 'Shevchenko\n');
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts/publish-public.mjs'), '--repo', repo, '--ref', 'HEAD', '--target', target, '--skip-build', '--blocklist', bl], { encoding: 'utf8' });
    expect(r.status, r.stdout + r.stderr).not.toBe(0);
    expect(r.stderr).toMatch(/STOP/);
    expect(git(target, 'rev-parse', 'HEAD')).toBe(head);
    expect(fs.readdirSync(target).sort()).toEqual(['.git', 'old.txt']);
    expect(() => checkTarget(repo, repo)).toThrow(/this repo/);
    const wt = path.join(tmp('kityz-pubwt-'), 'wt');
    git(repo, 'worktree', 'add', '-q', wt);
    expect(() => checkTarget(wt, repo)).toThrow(/worktree/);
  });

  it('коммит в клон: один «Release vX»; повтор без изменений — без коммита; манифест-diff', () => {
    const t = buildTree('HEAD', fixtureRepo());
    const target = tmp('kityz-pubtgt-');
    git(target, 'init', '-q');
    git(target, 'config', 'user.name', 'Kityz');
    git(target, 'config', 'user.email', 'kityz@users.noreply.github.com');
    try {
      expect(commitRelease(t.dir, target, '1.2.3')).toBe('Kityz <kityz@users.noreply.github.com>');
      expect(git(target, 'log', '--format=%s')).toBe('Release v1.2.3');
      expect(commitRelease(t.dir, target, '1.2.3')).toBeNull();
      expect(git(target, 'rev-list', '--count', 'HEAD')).toBe('1');
    } finally {
      t.cleanup();
    }
    expect(manifestDiff(['a\t1\t1', 'b\t2\t1'], ['b\t3\t1', 'c\t4\t1'])).toEqual({ added: ['c'], removed: ['a'], changed: ['b'] });
  });
});
