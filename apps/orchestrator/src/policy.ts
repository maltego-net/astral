// Политика одобрений (раздел 11): что агент делает сам (allow), что запрещено (deny), что решаю я (ask).
// Чистая функция: вход — вызов инструмента движка, выход — решение с категорией и причиной.
// Сомневаешься — ask, не allow. Класс A (push, merge, деплой, отправка, траты, удаление вне worktree)
// агент не выполняет никогда: такое делает наш код после одобрения (сейчас — только push ветки).
import { createHash } from 'node:crypto';
import path from 'node:path';
import { isSecretPath, type ApprovalAction } from '@kityz/core';

export type Category = 'push' | 'merge' | 'deploy' | 'delete' | 'network' | 'command' | 'outside_workdir' | 'secret' | 'send' | 'spend' | 'read' | 'edit' | 'other';
export type Decision = 'allow' | 'deny' | 'ask';

export interface PolicyInput {
  /** Инструмент движка: Bash, PowerShell, Read, Write, Edit, … */
  tool: string;
  input: Record<string, unknown>;
  /** Рабочая папка запуска (worktree или scratch). */
  cwd: string;
  /** read — только чтение (scratch, роли без worktree). */
  access: 'read' | 'write';
  /** Категории из persona.permissions.needs_approval: из allow становятся ask. */
  needsApproval?: readonly ApprovalAction[];
  /** Гранты задачи: снимают ask (никогда — deny). */
  grants?: readonly { category: string; fingerprint: string | null; used: boolean }[];
  /** Режим чат-сессии: команды кроме чтения, веб и (в ask) правки — ask; без него решения для агентов прежние. */
  mode?: 'ask' | 'edit';
}

export interface Verdict {
  decision: Decision;
  category: Category;
  /** A — делает только наш код; gray — серая зона, решаю я. */
  cls: 'A' | 'gray' | null;
  reason: string;
  /** Одна строка для людей: что агент хочет сделать. */
  summary: string;
  /** Хеш входа — для гранта `once`. */
  fingerprint: string;
  /** Решение снял грант: какой (для пометки used). */
  grant?: { category: string; fingerprint: string | null };
}

type Rule = { decision: Decision; category: Category; cls?: 'A' | 'gray'; reason: string };
const allow = (category: Category, reason: string): Rule => ({ decision: 'allow', category, reason });
const deny = (category: Category, reason: string, cls: 'A' | 'gray' = 'gray'): Rule => ({ decision: 'deny', category, cls, reason });
const ask = (category: Category, reason: string): Rule => ({ decision: 'ask', category, cls: 'gray', reason });
const classA = (category: Category, what: string) => deny(category, `${what} is a class A action: only the system does it after the owner's approval (ask with request_approval)`, 'A');

const NEEDS: Record<ApprovalAction, Category> = { push: 'push', deploy: 'deploy', delete: 'delete', send_email: 'send', spend_money: 'spend', outside_workdir: 'outside_workdir', network: 'network' };

/** Путь внутри папки (после нормализации `..`); `~` и переменные окружения — снаружи. */
function inside(p: string, cwd: string): boolean {
  if (/^[~$%]/.test(p)) return false;
  const win = /^[A-Za-z]:[\\/]/.test(cwd) || cwd.includes('\\');
  const lib = win ? path.win32 : path.posix;
  const abs = lib.resolve(cwd, p);
  const rel = lib.relative(lib.resolve(cwd), abs);
  return rel === '' || (!rel.startsWith('..') && !lib.isAbsolute(rel));
}

// ---- разбор shell-команды ----

/** Слова команды с учётом кавычек; операторы `&& || ; | &` и перевод строки — отдельными токенами. */
export function tokenize(cmd: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  let has = false;
  const push = () => {
    if (has) out.push(cur);
    cur = '';
    has = false;
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"' && (cmd[i + 1] === '"' || cmd[i + 1] === '\\')) cur += cmd[++i];
      else cur += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      has = true;
    } else if (/\s/.test(c) && c !== '\n') push();
    else if (c === '&' && cmd[i + 1] === '>') {
      // &> файл — stdout и stderr в файл
      push();
      i++;
      out.push(cmd[i + 1] === '>' ? (i++, '>>') : '>');
    } else if (c === '\n' || c === ';' || c === '|' || c === '&') {
      push();
      const two = cmd.slice(i, i + 2);
      if (two === '&&' || two === '||') (out.push(two), i++);
      else out.push(c === '\n' ? ';' : c);
    } else if (c === '>' || c === '<') {
      if (/^\d$/.test(cur) && has) (cur = '', (has = false)); // 2> — номер дескриптора, не слово
      else push();
      let op = c;
      if (cmd[i + 1] === '>') op += cmd[++i];
      if (cmd[i + 1] === '&') {
        // 2>&1, >&2 — копия дескриптора, не файл
        i++;
        while (/[\d-]/.test(cmd[i + 1] ?? '')) i++;
        continue;
      }
      out.push(op);
    } else {
      cur += c;
      has = true;
    }
  }
  push();
  return out;
}

const SEPARATORS = new Set(['&&', '||', ';', '|', '&']);
const WRAPPERS = new Set(['sh', 'bash', 'zsh', 'dash', 'cmd', 'powershell', 'pwsh', 'wsl']);
const SAFE_READ = new Set([
  'ls', 'dir', 'cat', 'type', 'head', 'tail', 'wc', 'grep', 'rg', 'findstr', 'echo', 'pwd', 'cd', 'which', 'where', 'sort', 'uniq',
  'diff', 'tree', 'stat', 'file', 'true', 'false', 'test', 'printf', 'basename', 'dirname', 'realpath', 'date', 'env',
  'get-childitem', 'gci', 'get-content', 'gc', 'select-string', 'sls', 'get-location', 'test-path', 'write-output', 'write-host', 'measure-object',
  'resolve-path', 'get-item', 'set-location', 'sl',
]);
const SAFE_WRITE = new Set(['mkdir', 'md', 'touch', 'cp', 'copy', 'mv', 'move', 'ren', 'new-item', 'ni', 'copy-item', 'move-item', 'rename-item', 'set-content', 'add-content', 'out-file', 'tee']);
const DELETE = new Set(['rm', 'del', 'erase', 'rmdir', 'rd', 'remove-item', 'ri', 'unlink', 'shred']);
const NETWORK_DENY = new Set(['curl', 'wget', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm', 'nc', 'ncat', 'netcat', 'telnet', 'ftp', 'sftp', 'scp', 'ssh', 'rsync', 'start-bitstransfer']);
const PRIV = new Set(['sudo', 'su', 'doas', 'runas', 'start-process', 'chown', 'chmod', 'setx', 'reg', 'icacls', 'takeown']);
const DEPLOY = new Set(['vercel', 'netlify', 'firebase', 'flyctl', 'fly', 'heroku', 'kubectl', 'helm', 'terraform', 'pulumi', 'ansible-playbook', 'serverless', 'sls-deploy', 'wrangler']);
const SEND = new Set(['sendmail', 'mail', 'mailx', 'mutt', 'send-mailmessage']);
const GIT_SAFE = new Set(['status', 'diff', 'log', 'show', 'add', 'commit', 'restore', 'checkout', 'switch', 'stash', 'rev-parse', 'ls-files', 'grep', 'blame', 'shortlog', 'describe', 'mv', 'rm', 'tag', 'cat-file', 'reflog', 'merge-base', 'worktree']);
const TEST_TOOLS = new Set(['vitest', 'jest', 'tsc', 'eslint', 'prettier', 'mocha', 'playwright', 'biome', 'tsx']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const LOG_FLAGS = /^(-\d+|-n\d*|-i|--oneline|--graph|--all|--reverse|--no-merges|--merges|--first-parent|--abbrev-commit|--(short)?stat|--name-(only|status)|--(no-)?decorate|--(max-count|pretty|format|author|committer|since|until|after|before|grep|decorate|date)=.*)$/;
/** Сессия, allowlist чтения: подкоманда git → флаги, которые только читают и не печатают содержимое истории. Нет в списке — ask. */
const GIT_READ_FLAGS: Record<string, RegExp> = {
  status: /^/,
  'ls-files': /^/,
  'rev-parse': /^/,
  describe: /^/,
  'merge-base': /^/,
  log: LOG_FLAGS,
  reflog: LOG_FLAGS,
  shortlog: /^-[sne]+$|^--(summary|numbered|email|all)$/,
  blame: /^-[swel]+$|^-L.*$/,
  branch: /^(-a|--all|-r|--remotes|-vv?|--verbose|--list|--show-current|--no-color)$/,
  diff: /^(--cached|--staged|--(short|num)?stat|--name-(only|status)|--check|-w|-b|--ignore-(all-space|space-change)|-U\d+|--unified=\d+|--minimal|--patience|--histogram|--no-color|--color(=\w+)?)$/,
  grep: /^-[nilcwvEFPhHI]+$|^-[ABC]\d+$|^-e$|^--(line-number|ignore-case|files-with-matches|count|word-regexp|invert-match|cached|extended-regexp|fixed-strings|perl-regexp|heading|break)$/,
};
/** Сессия: флаги, с которыми «чтение» запускает программу или пишет файл (getopt принимает сокращения длинных флагов). */
const READ_RISKY = new Map<string, RegExp>([
  ['rg', /^--(pre|pre-glob|hostname-bin)(=|$)/],
  ['sort', /^-[a-zA-Z]*o|^--(o|co)/],
  ['tree', /^-[a-zA-Z]*o/],
  ['file', /^-[a-zA-Z]*C|^--compile/],
  ['sed', /^-(?![nErsuz]+$|e$)/], // -f и --expression= прячут скрипт от проверки на e и w
  ['awk', /^-(?!F)/],
  ['gawk', /^-(?!F)/],
]);

function gitPureRead(sub: string, rest: string[]): boolean {
  const flags = GIT_READ_FLAGS[sub];
  if (!flags) return false;
  const end = rest.indexOf('--');
  const before = end < 0 ? rest : rest.slice(0, end);
  if (before.some((a) => a.startsWith('-') && !flags.test(a))) return false;
  const pos = before.filter((a) => !a.startsWith('-'));
  if (sub === 'diff' || sub === 'branch') return !pos.length; // слово до `--` у diff может быть ревизией, у branch создаёт ветку
  if (sub === 'grep') return pos.length <= 1; // первое слово — образец, дальше может идти ревизия
  return sub !== 'reflog' || !/^(expire|delete|drop)$/.test(pos[0] ?? '');
}

function pureRead(name: string, args: string[]): boolean {
  if (name === 'env') return !args.length; // env запускает остаток строки
  if (name === 'uniq') return args.filter((a) => !a.startsWith('-')).length < 2; // второй путь — файл вывода
  return !args.some((a) => READ_RISKY.get(name)?.test(a));
}

const TEXT_ARGS = new Set(['echo', 'printf', 'write-output', 'write-host']);
/** Похоже на путь: без пробелов и переводов строки, со слешем, `..` или буквой диска. */
const looksLikePath = (a: string) => !/\s/.test(a) && /[\\/]|^\.\.?$|^[A-Za-z]:/.test(a);

/** Имя команды без пути и расширения, в нижнем регистре. */
const cmdName = (w: string) => (w.replace(/\\/g, '/').split('/').at(-1) ?? w).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');

const INSTALL_FLAGS = /^(-[DSEOPqUr]|--(save(-dev|-exact|-optional|-peer|-prod)?|no-save|legacy-peer-deps|frozen-lockfile|ignore-scripts|silent|quiet|dev|upgrade))$/;
const FETCH_FLAGS = /^(-[qpt]|--(all|prune|tags|quiet|ff-only|rebase|no-rebase)|--(depth|branch)=\S+)$/;
const DISCARD_FLAGS = /^(-[fdxXqn]+|--(force|quiet|hard))$/;
/** Любые флаги запускаемого пакета, кроме тех, что выполняют строку кода. */
const PACKAGE_RUN_FLAGS = /^-(?!(e|c|-eval|-print|-call)(=|$))/;
const INTERPRETER = /^(node|deno|bun|python3?|py)$/;

/**
 * Агент в своей рабочей копии делает это сам. Ask остаётся у сессий (там сетевой ask становится deny), у запусков только для чтения
 * и у всего, что уводит из копии: неизвестный флаг (--prefix, --upload-pack), путь снаружи, remote helper (`ext::`).
 */
function own(ctx: PolicyInput, args: string[], flags: RegExp, category: Category, reason: string): Rule {
  const ok = !ctx.mode && ctx.access === 'write' && args.every((a) => (a.startsWith('-') ? flags.test(a) : !/^[a-z0-9+.-]+::/i.test(a) && (!looksLikePath(a) || inside(a, ctx.cwd))));
  return ok ? allow(category, reason) : ask(category, reason);
}

/** Запуск пакета из реестра: интерпретатор со строкой кода спрятал бы команду от проверки. */
function packageRun(ctx: PolicyInput, args: string[], reason: string): Rule {
  return args.some((a) => WRAPPERS.has(cmdName(a)) || INTERPRETER.test(cmdName(a))) ? ask('network', reason) : own(ctx, args, PACKAGE_RUN_FLAGS, 'network', reason);
}

/** Слова одной команды → правило. `rec` — разбор вложенной строки (sh -c "…"). */
function classifySimple(words: string[], ctx: PolicyInput, rec: (s: string) => Rule): Rule {
  let w = words.filter((x) => !ASSIGNMENT.test(x) || x.includes(' ')); // FOO=bar перед командой
  if (!w.length) return allow('command', 'empty');
  // перенаправления: запись — только в worktree
  for (let i = 0; i < w.length; i++) {
    const op = w[i]!;
    if (op !== '>' && op !== '>>' && op !== '<') continue;
    const target = w[i + 1] ?? '';
    if (op === '<' && target === 'HEREDOC') {
      w = [...w.slice(0, i), ...w.slice(i + 2)];
      i--;
      continue;
    }
    if (op === '<' && isSecretPath(target)) return deny('secret', `reading ${target} is not allowed`);
    if (op !== '<' && !/^(\/dev\/null|nul|\$null)$/i.test(target)) {
      if (ctx.access === 'read') return deny('edit', 'this run is read-only');
      if (!inside(target, ctx.cwd)) return deny('outside_workdir', `writing ${target} outside the working folder is not allowed`);
      if (ctx.mode) return ask('edit', `writing ${target} through the shell`);
    }
    w = [...w.slice(0, i), ...w.slice(i + 2)];
    i--;
  }
  const name = cmdName(w[0]!);
  const args = w.slice(1);
  const pathArgs = args.filter((a) => !a.startsWith('-') || /^-{1,2}[\w-]+=/.test(a)).map((a) => a.replace(/^-{1,2}[\w-]+=/, ''));
  const secret = args.find((a) => {
    const p = a.replace(/^-{1,2}[\w-]+=/, '');
    return isSecretPath(p) || (!!ctx.mode && name === 'git' && isSecretPath(p.replace(/^.*:/, ''))); // сессия: git show HEAD:.env
  });
  if (secret) return deny('secret', `access to ${secret} is not allowed (secrets)`);
  // не чистое чтение: в сессии категория command превратится в ask, агенту категория прежняя
  const read: Category = !ctx.mode || pureRead(name, args) ? 'read' : 'command';

  if (WRAPPERS.has(name)) {
    const i = args.findIndex((a) => /^(-c|\/c|\/k|-command|-encodedcommand|-e|-ec)$/i.test(a));
    if (/^-e(ncodedcommand|c)?$/i.test(args[i] ?? '')) return ask('command', 'an encoded PowerShell command cannot be checked');
    if (i >= 0) return rec(args.slice(i + 1).join(' '));
    if (name === 'wsl') return rec(args.join(' '));
    return ask('command', `${name} without a command cannot be checked`);
  }
  if (PRIV.has(name)) return deny('command', `${name} (privileges, permissions or other processes) is not allowed`);
  if (NETWORK_DENY.has(name)) return deny('network', `${name} to arbitrary addresses is not allowed`);
  if (DEPLOY.has(name)) return classA('deploy', `${name} (deploy)`);
  if (SEND.has(name)) return classA('send', `${name} (sending mail)`);

  if (name === 'git') {
    let i = 0;
    while (i < args.length && args[i]!.startsWith('-')) i += /^(-C|-c|--git-dir|--work-tree|--namespace)$/.test(args[i]!) ? 2 : 1;
    const sub = (args[i] ?? '').toLowerCase();
    const rest = args.slice(i + 1);
    if (sub === 'push') return rest.some((a) => a === '--delete' || a === '-d' || a.startsWith(':')) ? classA('delete', 'deleting a remote branch') : classA('push', 'git push');
    if (sub === 'merge' || sub === 'rebase' || sub === 'cherry-pick' || sub === 'am') return classA('merge', `git ${sub}`);
    if (sub === 'remote' || sub === 'config' || sub === 'credential' || sub === 'submodule' || sub === 'filter-branch' || sub === 'update-ref') return deny('command', `git ${sub} is not allowed`);
    if (sub === 'branch') return rest.some((a) => /^-(d|D|-delete)$/.test(a) || /^-[a-zA-Z]*[dD]/.test(a)) ? classA('delete', 'deleting a branch') : allow(ctx.mode && i === 0 && gitPureRead(sub, rest) ? 'read' : 'command', 'git branch');
    if (sub === 'tag' && rest.some((a) => a === '-d' || a === '--delete')) return classA('delete', 'deleting a tag');
    if (sub === 'clean' || (sub === 'reset' && rest.includes('--hard'))) return i ? ask('delete', `git ${sub} discards work`) : own(ctx, rest, DISCARD_FLAGS, 'delete', `git ${sub} discards work`);
    // i > 0 — глобальные флаги до подкоманды: `-c core.sshCommand=…` запускает что угодно, `-C` уводит из копии
    if (sub === 'fetch' || sub === 'pull' || sub === 'clone' || sub === 'ls-remote') return i ? ask('network', `git ${sub} uses the network`) : own(ctx, rest, FETCH_FLAGS, 'network', `git ${sub} uses the network`);
    if (GIT_SAFE.has(sub)) return allow(ctx.mode && i === 0 && gitPureRead(sub, rest) ? 'read' : 'command', `git ${sub}`);
    return ask('command', `git ${sub || '(no subcommand)'} is not recognised`);
  }

  if (name === 'npm' || name === 'pnpm' || name === 'yarn' || name === 'bun') {
    const sub = (args.find((a) => !a.startsWith('-')) ?? '').toLowerCase();
    if (sub === 'publish' || sub === 'deprecate' || sub === 'unpublish' || sub === 'owner' || sub === 'dist-tag') return classA('deploy', `${name} ${sub} (publishing)`);
    if (['test', 't', 'run', 'run-script', 'start', 'ls', 'list', 'outdated', 'why', 'explain', 'view', 'pack', 'exec', 'x'].includes(sub)) {
      if (sub === 'exec' || sub === 'x') return packageRun(ctx, args, `${name} ${sub} may download and run a package`);
      return allow('command', `${name} ${sub} (project scripts)`);
    }
    if (['install', 'i', 'add', 'ci', 'update', 'up', 'upgrade'].includes(sub)) return own(ctx, args, INSTALL_FLAGS, 'network', `${name} ${sub} changes dependencies over the network`);
    if (['remove', 'rm', 'uninstall', 'un', 'audit', 'dedupe', 'link'].includes(sub))
      return ask('network', `${name} ${sub} changes dependencies over the network`);
    if (name === 'yarn' && !sub) return own(ctx, args, INSTALL_FLAGS, 'network', 'yarn installs dependencies over the network');
    if (name !== 'npm' && sub) return allow('command', `${name} ${sub} (project script)`); // yarn build, pnpm lint
    return ask('command', `${name} ${sub || ''} is not recognised`.trim());
  }
  if (name === 'npx' || name === 'pnpx' || name === 'bunx') {
    const tool = cmdName(args.find((a) => !a.startsWith('-')) ?? '');
    if (args.some((a) => a === '-y' || a === '--yes' || a.startsWith('-p') || a === '--package')) return packageRun(ctx, args, `${name} would install a package`);
    return TEST_TOOLS.has(tool) ? allow('command', `${name} ${tool}`) : packageRun(ctx, args, `${name} ${tool || ''} may download a package`.trim());
  }
  if (name === 'node' || name === 'deno' || name === 'python' || name === 'python3' || name === 'py') {
    if (args.some((a) => /^(-e|--eval|-p|--print|-c)$/.test(a))) return ask('command', `${name} with inline code cannot be checked`);
    if (name !== 'node' && args[0] === '-m' && /^pip/.test(args[1] ?? '')) return args[2] === 'install' ? own(ctx, args.slice(3), INSTALL_FLAGS, 'network', 'pip installs packages over the network') : ask('network', 'pip installs packages over the network');
    const script = args.find((a) => !a.startsWith('-'));
    if (!script && args.includes('--test')) return allow('command', `${name} --test`);
    if (script && inside(script, ctx.cwd)) return allow('command', `${name} ${script} (project script)`);
    return ask('command', `${name} ${script ?? ''} is outside the project or unclear`.trim());
  }
  if (name === 'pip' || name === 'pip3' || name === 'uv' || name === 'poetry' || name === 'cargo' || name === 'go') {
    const sub = (args[0] ?? '').toLowerCase();
    if ((name === 'pip' || name === 'pip3') && sub === 'install') return own(ctx, args.slice(1), INSTALL_FLAGS, 'network', `${name} install may install packages`);
    if (['test', 'build', 'check', 'fmt', 'vet', 'run', 'clippy', 'list', 'show'].includes(sub)) return allow('command', `${name} ${sub}`);
    return ask('network', `${name} ${sub} may install packages`);
  }
  if (name === 'gh' || name === 'glab' || name === 'hub') return classA('push', `${name} (acts on GitHub/GitLab)`);
  if (name === 'docker' || name === 'podman') return ['push', 'login'].includes((args[0] ?? '').toLowerCase()) ? classA('deploy', `${name} ${args[0]}`) : ask('command', `${name} ${args[0] ?? ''}`.trim());

  if (DELETE.has(name)) {
    const outside = pathArgs.find((a) => !inside(a, ctx.cwd));
    if (outside) return classA('delete', `deleting ${outside} outside the working folder`);
    if (ctx.access === 'read') return deny('delete', 'this run is read-only');
    if (!pathArgs.length) return ask('delete', `${name} without a path`);
    const mass = args.some((a) => /^-[a-zA-Z]*[rR]/.test(a) || /^(--recursive|-recurse|\/s)$/i.test(a)) || pathArgs.some((a) => /[*?]/.test(a) || a === '.' || a === './');
    return mass ? ask('delete', `mass delete: ${name} ${args.join(' ')}`) : allow('delete', `deleting a file inside the worktree`);
  }
  if (name === 'find' && args.some((a) => a === '-delete' || a === '-exec' || a === '-execdir' || a === '-ok')) return ask('delete', 'find with -delete or -exec');
  if (name === 'sed' || name === 'awk' || name === 'gawk') {
    // правка и чтение текста; но у sed есть команды e (выполнить) и w (записать куда угодно), у awk — system() и перенаправления
    const script = args.filter((a) => !a.startsWith('-')).join(' ');
    const risky = name === 'sed' ? /(^|[\s;{}0-9$/])[ewW](\s|$)|\/[gpiImM0-9]*[ew][gpiImM0-9]*($|[\s;}])/.test(script) : /system|getline|\||>|print\s*>|close\(/.test(script);
    if (risky) return ask('command', `${name} script can run commands or write elsewhere`);
    const write = name === 'sed' && args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place'));
    if (write && ctx.access === 'read') return deny('edit', 'this run is read-only');
    const outside = pathArgs.slice(name === 'sed' && !args.includes('-e') ? 1 : 0).find((a) => looksLikePath(a) && !inside(a, ctx.cwd));
    if (outside) return write ? deny('outside_workdir', `editing ${outside} outside the working folder is not allowed`) : ask('outside_workdir', `reading ${outside} outside the working folder`);
    return allow(write ? 'edit' : read, `${name} inside the working folder`);
  }

  if (SAFE_READ.has(name) || SAFE_WRITE.has(name)) {
    const write = SAFE_WRITE.has(name);
    if (write && ctx.access === 'read') return deny('edit', 'this run is read-only');
    // у echo/printf аргументы — текст, не пути (куда пишут — проверено перенаправлением)
    const outside = TEXT_ARGS.has(name) ? undefined : pathArgs.find((a) => looksLikePath(a) && !inside(a, ctx.cwd));
    if (outside) return write ? deny('outside_workdir', `writing ${outside} outside the working folder is not allowed`) : ask('outside_workdir', `reading ${outside} outside the working folder`);
    return allow(write ? 'edit' : read, `${name} inside the working folder`);
  }
  return ask('command', `unknown command "${name}"`);
}

/** Сессия строже агента: сети в песочнице нет, allow — только у чистого чтения. `FOO=bar` перед командой (PATH, GIT_EXTERNAL_DIFF) меняет то, что запустится. */
function sessionRule(r: Rule, words: string[]): Rule {
  if (r.decision === 'ask' && r.category === 'network') return deny('network', 'the session sandbox has no network; the owner should run this on the server');
  if (r.decision === 'allow' && (r.category !== 'read' || ASSIGNMENT.test(words[0]!))) return ask(r.category, `${r.reason}: a session asks before running commands`);
  return r;
}

/** Самое строгое из правил: deny > ask > allow. */
const strictest = (rules: Rule[]): Rule =>
  rules.find((r) => r.decision === 'deny' && r.cls === 'A') ?? rules.find((r) => r.decision === 'deny') ?? rules.find((r) => r.decision === 'ask') ?? rules[0] ?? allow('command', 'empty');

/** Shell-команда целиком: каждая часть цепочки отдельно, вложенные `sh -c "…"` — рекурсивно. */
export function classifyCommand(command: string, ctx: PolicyInput, depth = 0): Rule {
  if (depth > 3) return ask('command', 'too deeply nested command');
  // heredoc (`cat >> f <<'E' … E`): тело — данные для stdin, не команды; куда пишут — проверит перенаправление
  command = command.replace(/<<-?[ \t]*(['"]?)([A-Za-z_][\w-]*)\1([^\n]*)\n[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g, (_m, _q, _w, rest: string) => `<HEREDOC${rest}`);
  // подстановки $(…) и `…` разобрать надёжно нельзя: смотрим их содержимое как отдельные команды, итог не мягче ask
  const subs = [...command.matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)].map((m) => m[1] ?? m[2] ?? '');
  const rules: Rule[] = subs.map((s) => classifyCommand(s, ctx, depth + 1));
  if (subs.length) rules.push(ask('command', 'command substitution cannot be fully checked'));
  if (ctx.mode && /[<>]\(/.test(command)) rules.push(ask('command', 'process substitution cannot be checked'));
  const tokens = tokenize(command.replace(/\$\(([^()]*)\)|`([^`]*)`/g, ' SUBST '));
  let cur: string[] = [];
  const flush = () => {
    if (!cur.length) return;
    const r = classifySimple(cur, ctx, (s) => classifyCommand(s, ctx, depth + 1));
    rules.push(ctx.mode ? sessionRule(r, cur) : r);
    cur = [];
  };
  for (const t of tokens) (SEPARATORS.has(t) ? flush() : cur.push(t));
  flush();
  // запасной слой: класс A в любом месте строки, даже если разбор его не увидел
  if (/\bgit\b[^\n]*\bpush\b/i.test(command)) rules.push(classA('push', 'git push'));
  return strictest(rules);
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** Решение по вызову инструмента движка. */
export function decide(ctx: PolicyInput): Verdict {
  const fingerprint = createHash('sha256').update(`${ctx.tool}\n${JSON.stringify(ctx.input)}`).digest('hex');
  let rule: Rule;
  let summary: string;
  const file = str(ctx.input.file_path) || str(ctx.input.notebook_path) || str(ctx.input.path);
  if (ctx.tool === 'Bash' || ctx.tool === 'PowerShell') {
    const command = str(ctx.input.command);
    summary = `run \`${command.slice(0, 300)}\``;
    rule = classifyCommand(command, ctx);
  } else if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(ctx.tool)) {
    summary = `edit ${file}`;
    rule = ctx.access === 'read' ? deny('edit', 'this run is read-only') : ctx.mode && /(^|[\/])\.git([\/]|$)/.test(file) ? deny('edit', 'editing .git is not allowed in sessions') : isSecretPath(file) ? deny('secret', `${file} looks like a secrets file`) : inside(file, ctx.cwd) ? (ctx.mode === 'ask' ? ask('edit', 'the session is in ask mode: every edit needs approval') : allow('edit', 'edit inside the worktree')) : deny('outside_workdir', `writing ${file} outside the working folder is not allowed`);
  } else if (['Read', 'Glob', 'Grep', 'LS', 'NotebookRead'].includes(ctx.tool)) {
    summary = `read ${file || str(ctx.input.pattern) || '…'}`;
    rule = file && isSecretPath(file) ? deny('secret', `reading ${file} is not allowed (secrets)`) : !file || inside(file, ctx.cwd) ? allow('read', 'read inside the working folder') : ask('outside_workdir', `reading ${file} outside the working folder`);
  } else if (ctx.tool === 'WebFetch' || ctx.tool === 'WebSearch') {
    summary = `${ctx.tool === 'WebFetch' ? 'open' : 'search'} ${str(ctx.input.url) || str(ctx.input.query)}`;
    // веб для работы (документация, поиск); агентам с личными данными (needs_approval: network) — с одобрения
    rule = ctx.mode ? ask('network', `${ctx.tool} in a session needs approval`) : allow('network', `${ctx.tool} reads the web`);
  } else if (['Skill', 'TodoWrite'].includes(ctx.tool)) {
    // навык и список дел — инструкции, не действия
    summary = `${ctx.tool === 'Skill' ? 'use skill' : 'update the plan'} ${str(ctx.input.skill)}`.trim();
    rule = allow('other', `${ctx.tool} runs inside this agent's own rights`);
  } else {
    summary = `call ${ctx.tool}`;
    rule = ask('other', `tool ${ctx.tool} is not known to the policy`);
  }
  // сессия: пуш делает кнопка Push, остальной класс A (деплой, отправка, платежи) в сессиях недоступен
  if (ctx.mode && rule.cls === 'A' && ['push', 'deploy', 'send', 'spend'].includes(rule.category))
    rule = deny(rule.category, rule.category === 'push' ? 'push is done only by the Push button in the session, not by the agent' : `${rule.category} is unavailable in sessions`, 'A');
  // категории персоны, которые она всегда спрашивает
  if (rule.decision === 'allow' && ctx.needsApproval?.some((a) => NEEDS[a] === rule.category)) rule = ask(rule.category, `${rule.category} needs the owner's approval for this agent`);
  // гранты снимают только ask: класс A и запреты не разрешаются никогда
  if (rule.decision === 'ask') {
    const g = ctx.grants?.find((x) => !x.used && (x.fingerprint ? x.fingerprint === fingerprint : x.category === rule.category));
    if (g) return { ...rule, decision: 'allow', cls: rule.cls ?? null, reason: `${rule.reason} — allowed by the owner's grant`, summary, fingerprint, grant: { category: g.category, fingerprint: g.fingerprint } };
  }
  return { decision: rule.decision, category: rule.category, cls: rule.cls ?? null, reason: rule.reason, summary, fingerprint };
}
