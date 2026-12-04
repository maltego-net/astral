// Git-синхронизация vault (5.1, VAULT_GIT=sync — только сервер; на ПК git ведёт obsidian-git).
// После записей — debounce 2 мин: add + commit; каждые 10 мин и перед push — pull --rebase; push без --force.
// Конфликт: rebase --abort → ветка = remote, мои версии конфликтных файлов — рядом «(conflict kityz …)», остальное — поверх.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface GitOptions {
  root: string;
  /** Deploy key только для vault-репо (VAULT_GIT_SSH_KEY). */
  sshKey?: string | undefined;
  onConflict: (files: string[]) => void;
  onStatus: (s: GitStatus) => void;
  record: (kind: 'ok' | 'conflict' | 'error', text: string) => void;
  now?: () => number;
  debounceMs?: number;
  pullEveryMs?: number;
  /** VAULT_MODE readonly / propose-only (5.8): только pull — ни коммитов, ни push. */
  pullOnly?: () => boolean;
}
export interface GitStatus {
  state: 'idle' | 'syncing' | 'ok' | 'offline' | 'conflict';
  lastSync: string | null;
  error: string | null;
}

const pad = (n: number) => String(n).padStart(2, '0');
/** `Inbox/X.md` → `Inbox/X (conflict kityz 2026-10-05 0912).md`. */
export function conflictName(file: string, at: Date): string {
  const ext = path.posix.extname(file);
  const stamp = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}${pad(at.getMinutes())}`;
  return `${file.slice(0, file.length - ext.length)} (conflict kityz ${stamp})${ext}`;
}

export function vaultGit(o: GitOptions) {
  const now = o.now ?? Date.now;
  let status: GitStatus = { state: 'idle', lastSync: null, error: null };
  let pending = new Set<string>();
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | null = null;
  let failures = 0;
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    ...(o.sshKey && { GIT_SSH_COMMAND: `ssh -i "${o.sshKey}" -o IdentitiesOnly=yes -o BatchMode=yes` }),
  };
  /** Без shell, хуки vault-репо не исполняются, автор — бот kityz. */
  const git = (args: string[]) =>
    new Promise<string>((resolve, reject) =>
      execFile(
        'git',
        ['-c', `core.hooksPath=${os.devNull}`, '-c', 'user.name=Kityz', '-c', 'user.email=kityz@localhost', ...args],
        { cwd: o.root, env, windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
        (e, out, err) => (e ? reject(Object.assign(e, { stderr: String(err) })) : resolve(String(out))),
      ),
    );
  const show = (spec: string) =>
    new Promise<Buffer | null>((resolve) =>
      execFile('git', ['-c', `core.hooksPath=${os.devNull}`, 'show', spec], { cwd: o.root, env, windowsHide: true, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer' }, (e, out) => resolve(e ? null : (out as Buffer))),
    );
  const set = (p: Partial<GitStatus>) => o.onStatus((status = { ...status, ...p }));
  const lines = (s: string) => s.split('\n').map((x) => x.trim()).filter(Boolean);

  async function commit(): Promise<void> {
    await git(['add', '-A']);
    if (!(await git(['status', '--porcelain'])).trim()) return;
    const who = [...pending].join(', ') || 'system';
    const n = lines(await git(['diff', '--cached', '--name-only'])).length;
    await git(['commit', '-q', '-m', `kityz: ${n} change${n === 1 ? '' : 's'} (${who})`]);
    pending = new Set();
  }

  /** Конфликт rebase: ветку — на remote, мои изменения — поверх; конфликтные файлы — копией рядом. */
  async function resolveConflict(): Promise<string[]> {
    const conflicted = lines(await git(['diff', '--name-only', '--diff-filter=U']));
    await git(['rebase', '--abort']);
    const base = (await git(['merge-base', 'HEAD', '@{u}'])).trim();
    const mine = lines(await git(['diff', '--name-only', base, 'HEAD']));
    const saved = new Map<string, Buffer | null>();
    for (const f of mine) saved.set(f, await show(`HEAD:${f}`));
    await git(['reset', '-q', '--hard', '@{u}']);
    const at = new Date(now());
    for (const [f, buf] of saved) {
      const target = conflicted.includes(f) ? conflictName(f, at) : f;
      const abs = path.join(o.root, ...target.split('/'));
      if (buf) (fs.mkdirSync(path.dirname(abs), { recursive: true }), fs.writeFileSync(abs, buf));
      else if (!conflicted.includes(f)) fs.rmSync(abs, { force: true });
    }
    await git(['add', '-A']);
    if ((await git(['status', '--porcelain'])).trim()) await git(['commit', '-q', '-m', `kityz: ${conflicted.length} conflict${conflicted.length === 1 ? '' : 's'}, both versions kept`]);
    return conflicted;
  }

  async function syncOnce(): Promise<void> {
    set({ state: 'syncing' });
    try {
      if (!o.pullOnly?.()) await commit();
      let conflicts: string[] = [];
      try {
        await git(['pull', '-q', '--rebase', '--autostash']);
      } catch (e) {
        if (!/conflict|could not apply|resolve all conflicts/i.test(`${(e as Error).message} ${(e as { stderr?: string }).stderr ?? ''}`)) throw e;
        conflicts = await resolveConflict();
      }
      if (!o.pullOnly?.()) await git(['push', '-q']); // никогда --force
      failures = 0;
      if (conflicts.length) {
        o.record('conflict', `Conflict in ${conflicts.join(', ')} — both versions kept`);
        o.onConflict(conflicts);
      }
      set({ state: conflicts.length ? 'conflict' : 'ok', lastSync: new Date(now()).toISOString(), error: null });
    } catch (e) {
      failures++;
      const msg = `${(e as { stderr?: string }).stderr ?? (e as Error).message}`.trim().split('\n').pop()!.slice(0, 300);
      o.record('error', msg);
      set({ state: 'offline', error: msg });
      // сеть: повтор с backoff, локальные коммиты на месте
      clearTimeout(timer);
      timer = setTimeout(() => void sync(), Math.min(30 * 60_000, 30_000 * 2 ** Math.min(failures, 6)));
    }
  }
  function sync(): Promise<void> {
    running ??= syncOnce().finally(() => (running = null));
    return running;
  }

  const interval = setInterval(() => void sync(), o.pullEveryMs ?? 10 * 60_000);
  return {
    /** Запись в vault: копим и синхронизируем через debounce. */
    changed(who: string) {
      pending.add(who);
      clearTimeout(timer);
      timer = setTimeout(() => void sync(), o.debounceMs ?? 2 * 60_000);
    },
    sync,
    status: () => status,
    close() {
      clearTimeout(timer);
      clearInterval(interval);
    },
  };
}
export type VaultGit = ReturnType<typeof vaultGit>;
