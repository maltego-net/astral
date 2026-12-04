// Слияние правок (5.4): base — последняя загруженная версия, mine — редактор, theirs — диск (Obsidian, git).
// Тело — diff3 по строкам; frontmatter — по ключам (разные ключи не конфликтуют), правки ключей переносятся на mine
// минимально (setProp/deleteProp). Битый YAML с любой стороны — весь текст по строкам.
import { diff3Merge } from 'node-diff3';
import { bodyOf, deleteProp, fmRange, readProps, setProp, type PropValue } from '@kityz/core/frontmatter';

export interface Conflict {
  mine: string[];
  theirs: string[];
  base: string[];
}
export type Chunk = { ok: string[] } | { conflict: Conflict };
export interface Merged {
  /** Есть пересекающиеся правки — нужен экран слияния. */
  clean: boolean;
  /** Готовый текст (если clean). */
  text: string;
  /** frontmatter (уже слитый) + куски тела для экрана слияния. */
  head: string;
  chunks: Chunk[];
  /** Ключи, изменённые по-разному с обеих сторон (берётся mine). */
  keyConflicts: string[];
}

const lines = (s: string) => s.split('\n');
const propsOf = (text: string): Map<string, PropValue> | null => {
  const p = readProps(text);
  if (p.status === 'broken') return null;
  return new Map(p.status === 'ok' ? p.props.map((x) => [x.key, x.value]) : []);
};
const same = (a: PropValue | undefined, b: PropValue | undefined) => JSON.stringify(a) === JSON.stringify(b);

/** Перенести на mine правки ключей из theirs (относительно base). */
function mergeFrontmatter(base: string, mine: string, theirs: string): { text: string; conflicts: string[] } | null {
  const b = propsOf(base), m = propsOf(mine), t = propsOf(theirs);
  if (!b || !m || !t) return null;
  let out = mine;
  const conflicts: string[] = [];
  for (const key of new Set([...b.keys(), ...t.keys()])) {
    const bv = b.get(key), mv = m.get(key), tv = t.get(key);
    if (same(bv, tv) || same(mv, tv)) continue;
    if (!same(bv, mv)) {
      conflicts.push(key);
      continue;
    }
    out = t.has(key) ? setProp(out, key, tv!) : deleteProp(out, key);
  }
  return { text: out, conflicts };
}

export function merge3(base: string, mine: string, theirs: string): Merged {
  const fm = fmRange(base) || fmRange(mine) || fmRange(theirs) ? mergeFrontmatter(base, mine, theirs) : { text: mine, conflicts: [] };
  const head = fm ? fm.text.slice(0, fmRange(fm.text)?.end ?? 0) : '';
  const pick = (s: string) => (fm ? bodyOf(s) : s);
  const regions = diff3Merge(lines(pick(mine)), lines(pick(base)), lines(pick(theirs)), { excludeFalseConflicts: true });
  const chunks: Chunk[] = regions.map((r) => (r.ok ? { ok: r.ok } : { conflict: { mine: r.conflict!.a, theirs: r.conflict!.b, base: r.conflict!.o } }));
  const clean = chunks.every((c) => 'ok' in c);
  return { clean, text: clean ? head + chunks.flatMap((c) => ('ok' in c ? c.ok : [])).join('\n') : '', head, chunks, keyConflicts: fm?.conflicts ?? [] };
}

export type Choice = 'mine' | 'theirs' | 'both';
/** Текст по выбору для каждого конфликта (по умолчанию — mine). */
export function resolve(m: Merged, choices: Choice[]): string {
  let i = 0;
  const body = m.chunks.flatMap((c) => {
    if ('ok' in c) return c.ok;
    const ch = choices[i++] ?? 'mine';
    return ch === 'mine' ? c.conflict.mine : ch === 'theirs' ? c.conflict.theirs : [...c.conflict.mine, ...c.conflict.theirs];
  });
  return m.head + body.join('\n');
}

/**
 * Окончания строк при сохранении: редактор работает с `\n`. Неизменённые строки в начале и в конце файла получают свои
 * исходные окончания (смешанные CRLF/LF не теряются), изменённая середина — преобладающее окончание файла.
 */
export function restoreEol(original: string, edited: string): string {
  if (!original.includes('\r')) return edited;
  const parts = original.split(/(\r\n|\r|\n)/);
  const lines: string[] = [], eols: string[] = [];
  for (let i = 0; i < parts.length; i += 2) (lines.push(parts[i]!), eols.push(parts[i + 1] ?? ''));
  const next = edited.split('\n');
  const crlf = eols.filter((e) => e === '\r\n').length >= eols.filter((e) => e === '\n').length;
  const dominant = crlf ? '\r\n' : '\n';
  let a = 0;
  while (a < lines.length && a < next.length && lines[a] === next[a]) a++;
  let b = 0;
  while (b < lines.length - a && b < next.length - a && lines[lines.length - 1 - b] === next[next.length - 1 - b]) b++;
  return next.map((l, i) => {
    if (i === next.length - 1) return l + (i >= next.length - b ? eols[lines.length - 1]! : '');
    const eol = i < a ? eols[i]! : i >= next.length - b ? eols[lines.length - (next.length - i)]! : dominant;
    return l + (eol || dominant);
  }).join('');
}
