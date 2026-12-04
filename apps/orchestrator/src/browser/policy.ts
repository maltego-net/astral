// Политика финальных действий робот-браузера (6.2): ask — моё одобрение со скриншотом, deny — нельзя совсем,
// auto_after — окно отмены (объявлено для 6.3: разрешённые контакты; сейчас не возвращается никогда).
import { DENIED_COMMITS } from '@kityz/core';

export type CommitDecision = { decision: 'ask' } | { decision: 'auto_after'; seconds: number } | { decision: 'deny'; reason: string };

export function decideCommit(c: { site: string; kind: string; allowedSites: readonly string[] }): CommitDecision {
  if (!c.allowedSites.includes(c.site)) return { decision: 'deny', reason: `the site "${c.site}" is not allowed for this task` };
  if (DENIED_COMMITS.has(c.kind)) return { decision: 'deny', reason: c.kind === 'pay' ? 'payments and orders are not available (no payment method until stage 7)' : 'deleting an account is never done by agents' };
  return { decision: 'ask' };
}
