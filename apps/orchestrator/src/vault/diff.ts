// Unified diff для карточки предложения правки vault (5.1): только текст, ≤ 400 строк, дальше «… N more lines».
// Общие начало и конец отрезаются, середина — LCS по строкам; огромная середина — замена целиком.
const MAX_CELLS = 4_000_000;
type Op = [' ' | '-' | '+', string];

function lines(s: string): string[] {
  if (!s) return [];
  const l = s.replace(/\r\n/g, '\n').split('\n');
  if (l.at(-1) === '') l.pop();
  return l;
}

function middle(a: string[], b: string[]): Op[] {
  if (a.length * b.length > MAX_CELLS) return [...a.map((x): Op => ['-', x]), ...b.map((x): Op => ['+', x])];
  const n = a.length, m = b.length;
  const t = new Uint32Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) t[i * (m + 1) + j] = a[i] === b[j] ? t[(i + 1) * (m + 1) + j + 1]! + 1 : Math.max(t[(i + 1) * (m + 1) + j]!, t[i * (m + 1) + j + 1]!);
  const out: Op[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) out.push([' ', a[i++]!]), j++;
    else if (t[(i + 1) * (m + 1) + j]! >= t[i * (m + 1) + j + 1]!) out.push(['-', a[i++]!]);
    else out.push(['+', b[j++]!]);
  }
  while (i < n) out.push(['-', a[i++]!]);
  while (j < m) out.push(['+', b[j++]!]);
  return out;
}

export function unifiedDiff(before: string, after: string, path: string, opts: { context?: number; maxLines?: number } = {}): string {
  const ctx = opts.context ?? 3;
  const max = opts.maxLines ?? 400;
  const a = lines(before), b = lines(after);
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const ops: Op[] = [...a.slice(0, p).map((x): Op => [' ', x]), ...middle(a.slice(p, a.length - s), b.slice(p, b.length - s)), ...a.slice(a.length - s).map((x): Op => [' ', x])];
  const head = [before ? `--- a/${path}` : '--- /dev/null', `+++ b/${path}`];
  if (!ops.some(([k]) => k !== ' ')) return [...head, '(no changes)'].join('\n');
  // ханки: изменения с ctx строками контекста вокруг
  const out: string[] = [];
  let k = 0;
  let ai = 0, bi = 0;
  while (k < ops.length) {
    while (k < ops.length && ops[k]![0] === ' ') (k++, ai++, bi++);
    if (k >= ops.length) break;
    const start = Math.max(0, k - ctx);
    let end = k;
    let last = k;
    while (end < ops.length && (ops[end]![0] !== ' ' || end - last <= ctx * 2)) {
      if (ops[end]![0] !== ' ') last = end;
      end++;
    }
    end = Math.min(ops.length, last + ctx + 1);
    const back = k - start;
    const as = ai - back, bs = bi - back;
    const hunk = ops.slice(start, end);
    const al = hunk.filter(([x]) => x !== '+').length, bl = hunk.filter(([x]) => x !== '-').length;
    out.push(`@@ -${al ? as + 1 : as},${al} +${bl ? bs + 1 : bs},${bl} @@`, ...hunk.map(([x, t]) => `${x}${t}`));
    for (let q = k; q < end; q++) {
      if (ops[q]![0] !== '+') ai++;
      if (ops[q]![0] !== '-') bi++;
    }
    k = end;
  }
  const all = [...head, ...out];
  return all.length > max ? [...all.slice(0, max), `… ${all.length - max} more lines`].join('\n') : all.join('\n');
}
