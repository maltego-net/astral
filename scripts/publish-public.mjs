#!/usr/bin/env node
// Публичная версия (6.6): дерево из git archive <ref> → allowlist → denylist → overrides → сканеры → сборка и тесты → манифест →
// один коммит в отдельный клон (--target). Никакой связи с историей этого репо; любая находка — стоп, --target не тронут.
//   node scripts/publish-public.mjs --ref <tag|commit> [--dry-run] [--push] [--target ../astral-public]
//        [--skip-build]          без сборки и тестов на дереве (быстрая проверка; для настоящей публикации — нет)
//        [--blocklist <file>]    личный чёрный список (по умолчанию ~/.config/kityz/personal-blocklist.txt) — обязателен
//        [--repo <dir>]          исходный репо (по умолчанию этот; тесты — фикстур-репо)
// Автор коммита — user.name / user.email из git config клона --target (там — noreply-адрес).
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { defaultBlocklist, globToRegExp, loadBlocklist, loadExceptions, loadGeneric, scanTree, selectFiles } from './scan-personal.mjs';

export { globToRegExp, selectFiles };

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_FILE = 5 * 1024 * 1024;

const readRules = (file) =>
  fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')) : [];

// ---------- шаги ----------
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1 << 30 }).trim();
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const walk = (root, dir = '') =>
  fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = dir ? `${dir}/${e.name}` : e.name;
    return e.isDirectory() && !e.isSymbolicLink() ? walk(root, rel) : [rel];
  });

/** Клон --target не должен быть этим репо или его worktree (иначе push с приватной историей). */
export function checkTarget(target, repo = REPO) {
  const real = (p) => fs.realpathSync.native(p).toLowerCase();
  const t = real(target), r = real(repo);
  if (t === r || t.startsWith(r + path.sep)) throw new Error(`--target ${target} is this repo or inside it`);
  if (!fs.existsSync(path.join(target, '.git'))) throw new Error(`--target ${target} is not a git clone (git init it first, with its own remote)`);
  const common = (p) => real(path.resolve(p, git(p, 'rev-parse', '--git-common-dir')));
  if (common(target) === common(repo)) throw new Error(`--target ${target} is a worktree of this repo`);
}

/** Сканеры по дереву публикации; каждый обязателен. → список находок (строки). */
export function runScanners(dir, { blocklist, allowMissingTools = false } = {}) {
  const found = [];
  const tool = (name, args, parse) => {
    const r = spawnSync(name, args, { encoding: 'utf8', maxBuffer: 1 << 28 });
    if (r.error) {
      if (allowMissingTools) return console.warn(`!! ${name} is not installed — skipped (tests only)`);
      return found.push(`${name}: not installed (required)`);
    }
    for (const f of parse(r)) found.push(`${name}: ${f}`);
  };
  const report = path.join(path.dirname(dir), 'gitleaks.json');
  tool('gitleaks', ['dir', dir, '--no-banner', '--redact', '--exit-code', '3', '--report-format', 'json', '--report-path', report], (r) =>
    r.status === 3
      ? JSON.parse(fs.readFileSync(report, 'utf8') || '[]').map((x) => `${path.relative(dir, x.File)}:${x.StartLine} ${x.RuleID}`)
      : r.status === 0
        ? []
        : [`exit ${r.status}: ${r.stderr.slice(-300)}`],
  );
  tool('trufflehog', ['filesystem', dir, '--json', '--no-update', '--fail'], (r) => {
    const hits = r.stdout.split('\n').filter((l) => l.includes('"DetectorName"')).map((l) => {
      const x = JSON.parse(l);
      return `${x.SourceMetadata?.Data?.Filesystem?.file ?? '?'} ${x.DetectorName}${x.Verified ? ' (verified)' : ''}`;
    });
    return hits.length || r.status === 0 || r.status === 183 ? hits : [`exit ${r.status}: ${r.stderr.slice(-300)}`];
  });
  if (!blocklist || !fs.existsSync(blocklist)) found.push(`scan-personal: no personal blocklist (${blocklist}) — publishing is refused`);
  else {
    const rules = [...loadGeneric(path.join(dir, 'config/scan-generic.yaml')), ...loadBlocklist(blocklist)];
    const exceptions = loadExceptions(path.join(dir, 'config/scan-exceptions.yaml'));
    // config/scan-exceptions.yaml пропускается самим сканером: каждое исключение с причиной
    for (const f of scanTree(dir, { rules, exceptions })) found.push(`scan-personal: ${f.file}:${f.line} ${f.rule}${f.personal ? '' : ` ${f.match}`}`);
  }
  for (const f of walk(dir)) {
    const st = fs.lstatSync(path.join(dir, f));
    if (st.isSymbolicLink()) {
      const to = path.resolve(path.dirname(path.join(dir, f)), fs.readlinkSync(path.join(dir, f)));
      if (!to.startsWith(dir + path.sep)) found.push(`symlink: ${f} points outside the tree`);
    } else if (st.size > MAX_FILE) found.push(`size: ${f} is ${(st.size / 1048576).toFixed(1)} MB (> 5 MB)`);
  }
  return found;
}

/** npm pack --dry-run по пакетам: в пакеты не попадает то, что не прошло бы фильтр. */
function packCheck(dir, deny) {
  const found = [];
  const d = deny.filter((p) => !p.startsWith('!')).map(globToRegExp);
  for (const ws of ['apps', 'packages'].flatMap((x) => (fs.existsSync(path.join(dir, x)) ? fs.readdirSync(path.join(dir, x)).map((n) => `${x}/${n}`) : []))) {
    if (!fs.existsSync(path.join(dir, ws, 'package.json'))) continue;
    const r = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: path.join(dir, ws), encoding: 'utf8', shell: process.platform === 'win32' });
    if (r.status !== 0) continue; // private-пакеты без files — npm может отказать; дерево уже отфильтровано
    for (const f of JSON.parse(r.stdout)[0]?.files ?? []) if (d.some((re) => re.test(`${ws}/${f.path}`)) || f.size > MAX_FILE) found.push(`npm pack: ${ws}/${f.path}`);
  }
  return found;
}

export function manifest(dir) {
  return walk(dir).sort().map((f) => {
    const b = fs.readFileSync(path.join(dir, f));
    return `${f}\t${sha256(b)}\t${b.length}`;
  });
}
export function manifestDiff(prev, next) {
  const m = (lines) => new Map(lines.map((l) => [l.split('\t')[0], l.split('\t')[1]]));
  const a = m(prev), b = m(next);
  return {
    added: [...b.keys()].filter((k) => !a.has(k)),
    removed: [...a.keys()].filter((k) => !b.has(k)),
    changed: [...b.keys()].filter((k) => a.has(k) && a.get(k) !== b.get(k)),
  };
}

/** Собирает дерево публикации во временной папке (0700). → { dir, files, cleanup } */
export function buildTree(ref, repo = REPO) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kityz-publish-'));
  fs.chmodSync(tmp, 0o700);
  const cleanup = () => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  try {
    const archive = path.join(tmp, 'archive');
    const out = path.join(tmp, 'public');
    fs.mkdirSync(archive);
    fs.mkdirSync(out);
    // только закоммиченное: git archive, никаких файлов рабочей копии
    // autocrlf=false: байты как в репо (на Windows глобальный autocrlf дал бы CRLF)
    const tar = execFileSync('git', ['-c', 'core.autocrlf=false', 'archive', '--format=tar', ref], { cwd: repo, maxBuffer: 1 << 30 });
    fs.writeFileSync(path.join(tmp, 'a.tar'), tar);
    // относительные пути: GNU tar из Git for Windows принимает «C:» за адрес хоста
    execFileSync('tar', ['-xf', 'a.tar', '-C', 'archive'], { cwd: tmp, stdio: 'ignore' });
    const all = walk(archive);
    const allow = readRules(path.join(archive, 'config/public.allowlist'));
    const deny = readRules(path.join(archive, 'config/public.denylist'));
    if (!allow.length) throw new Error('config/public.allowlist is missing or empty at this ref');
    const files = selectFiles(all, allow, deny);
    for (const f of files) {
      fs.mkdirSync(path.dirname(path.join(out, f)), { recursive: true });
      fs.cpSync(path.join(archive, f), path.join(out, f), { verbatimSymlinks: true });
    }
    for (const line of readRules(path.join(archive, 'config/public.overrides'))) {
      const [from, to] = line.split('->').map((s) => s.trim());
      if (!from || !to) throw new Error(`config/public.overrides: bad line "${line}"`);
      fs.mkdirSync(path.dirname(path.join(out, to)), { recursive: true });
      fs.copyFileSync(path.join(archive, from), path.join(out, to));
      if (from !== to) fs.rmSync(path.join(out, from), { force: true });
    }
    return { dir: out, deny, cleanup };
  } catch (e) {
    cleanup();
    throw e;
  }
}

function syncInto(src, target) {
  for (const e of fs.readdirSync(target)) if (e !== '.git') fs.rmSync(path.join(target, e), { recursive: true, force: true });
  fs.cpSync(src, target, { recursive: true, verbatimSymlinks: true });
}

/** Дерево → клон: всё, кроме .git, заменяется; изменений нет — коммита нет (→ null), иначе автор коммита. */
export function commitRelease(src, target, version) {
  syncInto(src, target);
  git(target, 'add', '-A');
  if (!git(target, 'status', '--porcelain')) return null;
  let author;
  try {
    author = `${git(target, 'config', 'user.name')} <${git(target, 'config', 'user.email')}>`;
  } catch {
    throw new Error(`set the author in ${target}: git config user.name / user.email (the noreply address)`);
  }
  git(target, 'commit', '-q', '-m', `Release v${version}`);
  return author;
}

// ---------- CLI ----------
async function main() {
  const { values: o } = parseArgs({
    options: {
      ref: { type: 'string' }, 'dry-run': { type: 'boolean' }, push: { type: 'boolean' }, target: { type: 'string' }, 'skip-build': { type: 'boolean' },
      blocklist: { type: 'string' }, 'allow-missing-tools': { type: 'boolean' }, repo: { type: 'string' },
    },
  });
  const repo = path.resolve(o.repo ?? REPO);
  if (!o.ref) throw new Error('--ref <tag|commit> is required');
  const dry = !!o['dry-run'];
  if (!dry && o['allow-missing-tools']) throw new Error('--allow-missing-tools is for tests and --dry-run only');
  const target = path.resolve(o.target ?? path.join(repo, '..', 'astral-public'));
  if (!dry) checkTarget(target, repo);
  const commit = git(repo, 'rev-parse', '--verify', `${o.ref}^{commit}`);
  const version = JSON.parse(git(repo, 'show', `${commit}:package.json`)).version;
  console.log(`publish ${o.ref} (${commit.slice(0, 10)}, v${version})${dry ? ' — dry run' : ` → ${target}`}`);

  const t = buildTree(commit, repo);
  try {
    const found = [...runScanners(t.dir, { blocklist: o.blocklist ?? defaultBlocklist(), allowMissingTools: !!o['allow-missing-tools'] }), ...packCheck(t.dir, t.deny)];
    const lines = manifest(t.dir);
    const relDir = path.join(repo, 'docs/release');
    fs.mkdirSync(relDir, { recursive: true });
    const name = `public-manifest-${(o.ref === 'HEAD' ? commit.slice(0, 10) : o.ref).replace(/[^\w.-]/g, '_')}.txt`;
    // прошлый манифест — самый свежий другой файл
    const prevFile = fs.readdirSync(relDir).filter((f) => f.startsWith('public-manifest-') && f !== name).sort((a, b) => fs.statSync(path.join(relDir, b)).mtimeMs - fs.statSync(path.join(relDir, a)).mtimeMs)[0];
    const diff = manifestDiff(prevFile ? fs.readFileSync(path.join(relDir, prevFile), 'utf8').trim().split('\n') : [], lines);
    fs.writeFileSync(path.join(relDir, name), lines.join('\n') + '\n');
    const top = [...new Set(lines.map((l) => l.split('\t')[0].split('/')[0]))];
    console.log(`\nfiles: ${lines.length}; top level: ${top.join(', ')}`);
    console.log(`vs ${prevFile ?? 'nothing'}: +${diff.added.length} −${diff.removed.length} ~${diff.changed.length}`);
    for (const k of ['added', 'removed', 'changed']) for (const f of diff[k].slice(0, 40)) console.log(`  ${k[0] === 'a' ? '+' : k[0] === 'r' ? '−' : '~'} ${f}`);
    console.log(`exceptions: ${loadExceptions(path.join(t.dir, 'config/scan-exceptions.yaml')).map((e) => `${e.path} — ${e.reason}`).join('\n            ') || 'none'}`);
    if (found.length) {
      console.error(`\nSTOP — ${found.length} finding(s):\n${found.map((f) => `  ${f}`).join('\n')}`);
      return 1;
    }
    console.log(`\nscanners: gitleaks, trufflehog, scan-personal (+ media metadata), size, symlinks, npm pack — clean${o['allow-missing-tools'] ? ' (missing tools skipped, see above)' : ''}`);

    if (!o['skip-build']) {
      const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      for (const args of [['ci', '--no-audit', '--no-fund'], ['run', 'build:web'], ['run', 'check'], ['run', 'test:ui', '--', '--project=chromium-desktop'], ['run', 'e2e:escape']]) {
        console.log(`\n$ npm ${args.join(' ')}`);
        const r = spawnSync(npm, args, { cwd: t.dir, stdio: 'inherit', shell: process.platform === 'win32' });
        if (r.status !== 0) {
          console.error(`STOP — npm ${args.join(' ')} failed on the published tree (did the allowlist cut something?)`);
          return 1;
        }
      }
      fs.rmSync(path.join(t.dir, 'node_modules'), { recursive: true, force: true });
      for (const d of ['apps/web/dist', 'test-results', 'data']) fs.rmSync(path.join(t.dir, d), { recursive: true, force: true });
    } else console.warn('!! --skip-build: the tree was not built or tested');

    if (dry) return 0;
    const author = commitRelease(t.dir, target, version);
    if (!author) {
      console.log('\nno changes — no commit');
      return 0;
    }
    console.log(`\ncommitted "Release v${version}" in ${target} as ${author}`);

    if (o.push) {
      const remote = git(target, 'remote', 'get-url', 'origin');
      console.log(`\n${git(target, 'show', '--stat', '--oneline', 'HEAD').split('\n').slice(0, 30).join('\n')}\n\npush to ${remote}`);
      const repoName = remote.replace(/\.git$/, '').split(/[/:]/).slice(-2).join('/');
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const typed = (await rl.question(`type the repo name (${repoName}) to push: `)).trim();
      rl.close();
      if (typed !== repoName) {
        console.log('not pushed');
        return 1;
      }
      execFileSync('git', ['push', 'origin', 'HEAD'], { cwd: target, stdio: 'inherit' });
    }
    return 0;
  } finally {
    t.cleanup();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (c) => process.exit(c),
    (e) => {
      console.error(`publish-public: ${e.message}`);
      process.exit(1);
    },
  );
}
