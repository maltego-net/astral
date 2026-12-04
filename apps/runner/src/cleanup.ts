// Уборка (шаг 3.8) на стороне раннера: только наше и только по точным именам из БД оркестратора.
// Рабочая копия — путь строится здесь из taskId (uuid), ветка — kityz/… и только если не изменена после агента.
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { OrchestratorCleanup, RunnerMessage } from '@kityz/core';
import type { z } from 'zod';
import { git, resolveRepo } from './job.ts';
import { wslOutput, type WslConfig } from './wsl.ts';

type Cleanup = z.infer<typeof OrchestratorCleanup>;
type Result = Extract<RunnerMessage, { type: 'cleanup.done' }>['results'][number];
const HOUR = 3_600_000;

export async function cleanup(
  m: Cleanup,
  cfg: { roots: readonly string[]; worktreesDir: string; scratchDir: string; wsl?: WslConfig | undefined; removeAttachments?: ((taskId: string) => Promise<void>) | undefined },
): Promise<RunnerMessage> {
  const signal = AbortSignal.timeout(300_000);
  const results: Result[] = [];

  for (const taskId of m.workspaces) {
    const r: Result = { kind: 'workspace', target: taskId, ok: true };
    try {
      // клон агента в WSL: ~/workspaces/<uuid> (taskId проверен схемой — без / и ..)
      if (cfg.wsl) {
        const dir = `/home/agent/workspaces/${taskId}`;
        const kb = await wslOutput(cfg.wsl, ['sh', '-c', `[ -d ${dir} ] && du -sk ${dir} | cut -f1 || echo 0`]);
        r.bytes = Number(kb) * 1024 || 0;
        if (!m.dryRun && r.bytes) await wslOutput(cfg.wsl, ['rm', '-rf', dir]);
        // вложения задачи (/var/lib/kityz/attachments/<taskId>) — не agent'а: удаляет только kityz-recv от kityz-in
        if (!m.dryRun) await cfg.removeAttachments?.(taskId);
      }
      // старый git worktree на Windows (до 3.5 и режим local): git worktree remove в его репо
      const wt = path.join(cfg.worktreesDir, taskId);
      if (existsSync(wt) && !m.dryRun) {
        // .git-файл worktree мог переписать агент: fsmonitor из подставленного config не запускаем
        const safe = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'];
        const common = path.resolve(wt, await git(wt, [...safe, 'rev-parse', '--git-common-dir'], signal));
        await git(path.dirname(common), [...safe, 'worktree', 'remove', '--force', wt], signal);
        await git(path.dirname(common), [...safe, 'worktree', 'prune'], signal);
      }
    } catch (e) {
      Object.assign(r, { ok: false, error: (e as Error).message.slice(0, 1_000) });
    }
    results.push(r);
  }

  for (const b of m.branches) {
    const r: Result = { kind: 'branch', target: b.branch, ok: true };
    try {
      const top = await resolveRepo(b.repoPath, { roots: cfg.roots, signal });
      const ref = `refs/heads/${b.branch}`;
      const tip = await git(top, ['rev-parse', '--verify', '--quiet', ref], signal).catch(() => '');
      if (!tip) throw new Error('branch does not exist');
      if (!tip.startsWith(b.sha)) throw new Error(`branch moved after the agent (${tip.slice(0, 7)} ≠ ${b.sha.slice(0, 7)}), kept`);
      if ((await git(top, ['worktree', 'list', '--porcelain'], signal)).split('\n').includes(`branch ${ref}`)) throw new Error('branch is checked out, kept');
      // update-ref с ожидаемым значением: ветку не тронем, если она изменилась в последний момент
      if (!m.dryRun) await git(top, ['update-ref', '-d', ref, tip], signal);
    } catch (e) {
      Object.assign(r, { ok: false, error: (e as Error).message.slice(0, 1_000) });
    }
    results.push(r);
  }

  // осиротевшие временные копии (scratch / readonly / ephemeral) старше часа — их имена наши (jobId)
  if (!m.dryRun) {
    for (const name of await fs.readdir(cfg.scratchDir).catch(() => [] as string[])) {
      const p = path.join(cfg.scratchDir, name);
      const st = await fs.stat(p).catch(() => null);
      if (st && Date.now() - st.mtimeMs > HOUR) await fs.rm(p, { recursive: true, force: true }).catch(() => {});
    }
    if (cfg.wsl) await wslOutput(cfg.wsl, ['sh', '-c', 'find /home/agent/scratch -mindepth 1 -maxdepth 1 -mmin +60 -exec rm -rf {} + 2>/dev/null; true']).catch(() => {});
  }
  return { type: 'cleanup.done', requestId: m.requestId, results };
}
