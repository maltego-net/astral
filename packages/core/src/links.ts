// Wikilinks (5.4): разбор `[[Note#Heading^block|alias]]` / `![[embed]]` и разрешение имени как в Obsidian.
// Чистые функции — их зовут индекс оркестратора, переименование и тесты.

export interface WikiLink {
  /** Как в ссылке: «Note» или «Folder/Note», без #, ^ и |. */
  name: string;
  heading: string | null;
  block: string | null;
  alias: string | null;
  embed: boolean;
  /** Строка с 1. */
  line: number;
  /** Смещения всей ссылки `[[…]]` (с `!`) в тексте. */
  start: number;
  end: number;
}

const LINK = /(!?)\[\[([^\[\]\n]+?)\]\]/g;

/** Код (```…```, `…`) и %%комментарии%% — не ссылки: вместо них пробелы той же длины (смещения сохраняются). */
function mask(text: string): string {
  const blank = (m: string) => m.replace(/[^\n]/g, ' ');
  return text
    .replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, blank)
    .replace(/`[^`\n]+`/g, blank)
    .replace(/%%[\s\S]*?%%/g, blank);
}

export function parseLinks(text: string): WikiLink[] {
  const src = mask(text);
  const out: WikiLink[] = [];
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  const lineOf = (pos: number) => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  for (const m of src.matchAll(LINK)) {
    const inner = text.slice(m.index! + m[1]!.length + 2, m.index! + m[0].length - 2);
    const bar = inner.indexOf('|');
    const target = (bar < 0 ? inner : inner.slice(0, bar)).trim();
    const alias = bar < 0 ? null : inner.slice(bar + 1);
    const cut = target.search(/[#^]/);
    const name = (cut < 0 ? target : target.slice(0, cut)).trim();
    const rest = cut < 0 ? '' : target.slice(cut);
    let heading: string | null = null, block: string | null = null;
    if (rest.startsWith('#^')) block = rest.slice(2);
    else if (rest.startsWith('^')) block = rest.slice(1);
    else if (rest.startsWith('#')) heading = rest.slice(1).replace(/#/g, ' ').trim() || null;
    out.push({ name, heading, block, alias, embed: m[1] === '!', line: lineOf(m.index!), start: m.index!, end: m.index! + m[0].length });
  }
  return out;
}

/** `Career/Projects/Kityz.md` → `Kityz`; не-md файлы — с расширением (`img.png`). */
export const noteName = (path: string) => {
  const base = path.split('/').pop()!;
  return /\.md$/i.test(base) ? base.slice(0, -3) : base;
};

export interface LinkTarget {
  path: string;
  aliases?: string[];
}

const dir = (p: string) => p.split('/').slice(0, -1);
/** Близость путей: длина общего префикса папок, потом меньшая глубина. */
const closeness = (a: string, from: string) => {
  const x = dir(a), y = dir(from);
  let n = 0;
  while (n < x.length && n < y.length && x[n]!.toLowerCase() === y[n]!.toLowerCase()) n++;
  return n * 1000 - x.length;
};

/**
 * Разрешение как в Obsidian: без учёта регистра; ссылка с папкой — по хвосту пути; иначе точное имя файла (`.md` можно
 * опустить); несколько — ближайший к текущей заметке путь; потом aliases. Пустое имя — сама заметка (`[[#Heading]]`).
 */
export function resolveLink(name: string, from: string, files: readonly LinkTarget[]): string | null {
  const want = name.trim().replace(/\\/g, '/').toLowerCase();
  if (!want) return from;
  const withMd = /\.[a-z0-9]+$/i.test(want) && !want.endsWith('.md') ? want : want.replace(/\.md$/, '') + '.md';
  const pick = (list: readonly LinkTarget[]) => (list.length ? [...list].sort((a, b) => closeness(b.path, from) - closeness(a.path, from) || a.path.localeCompare(b.path))[0]!.path : null);
  if (want.includes('/')) {
    const tail = files.filter((f) => f.path.toLowerCase() === withMd || f.path.toLowerCase().endsWith(`/${withMd}`));
    if (tail.length) return pick(tail);
  }
  const base = withMd.split('/').pop()!;
  const exact = files.filter((f) => f.path.split('/').pop()!.toLowerCase() === base);
  if (exact.length) return pick(exact);
  const bare = want.split('/').pop()!;
  const byAlias = files.filter((f) => f.aliases?.some((a) => a.toLowerCase() === bare));
  return pick(byAlias);
}

/** `[[Old|alias]]` → `[[New|alias]]`, `[[Folder/Old#H]]` → `[[New#H]]` (или путь, если имя не уникально): меняется только имя. */
export function renameLinkText(raw: string, newTarget: string): string {
  const m = /^(!?)\[\[([^\[\]\n]+?)\]\]$/.exec(raw);
  if (!m) return raw;
  const inner = m[2]!;
  const bar = inner.indexOf('|');
  const target = bar < 0 ? inner : inner.slice(0, bar);
  const cut = target.search(/[#^]/);
  const rest = cut < 0 ? '' : target.slice(cut);
  return `${m[1]}[[${newTarget}${rest}${bar < 0 ? '' : inner.slice(bar)}]]`;
}
