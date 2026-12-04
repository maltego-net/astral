// История заметок: мои отдельно от служебных, по дням изменения — чтобы старая заметка не «пропадала» за новыми.

/** Мои заметки: логи и память агентов (AI/) и системная папка не вытесняют их из списков. */
export const ownNote = (path: string) => !/^(AI|_System)\//.test(path);

/** Группа по дню изменения: Today, Yesterday, This week, дальше — по месяцам. */
export function periodOf(mtime: string | null, now = new Date()): string {
  if (!mtime) return 'Earlier';
  const d = new Date(mtime);
  const midnight = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((midnight(now) - midnight(d)) / 86_400_000);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return 'This week';
  return d.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
}

export interface HistoryNote {
  path: string;
  mtime: string | null;
}

/** Заметки от свежих к старым; соседние с одной подписью — в одну группу. `limit` — сколько показать всего. */
export function history<T extends HistoryNote>(notes: readonly T[], o: { query: string; system: boolean; limit: number; now?: Date }): { total: number; groups: [string, T[]][] } {
  const q = o.query.trim().toLowerCase();
  const rows = notes.filter((n) => /\.md$/i.test(n.path) && (o.system || ownNote(n.path)) && n.path.toLowerCase().includes(q)).sort((a, b) => (b.mtime ?? '').localeCompare(a.mtime ?? ''));
  const groups: [string, T[]][] = [];
  for (const n of rows.slice(0, o.limit)) {
    const period = periodOf(n.mtime, o.now);
    const last = groups.at(-1);
    if (last?.[0] === period) last[1].push(n);
    else groups.push([period, [n]]);
  }
  return { total: rows.length, groups };
}
