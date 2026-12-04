/// <reference lib="dom" />
// Код, который browserd выполняет внутри страницы (наш, не агента): снимок доступности с ref'ами,
// редакция чужих переписок, поиск финальных действий. Один синхронный проход — страница не успевает
// подменить DOM между «что скрыть» и «что показать». Функция самодостаточна: её текст уходит в браузер.

/** Цель в виде для страницы: регулярки — [source, flags]. */
export interface PageTarget {
  css?: string | undefined;
  role?: string | undefined;
  name?: [string, string] | undefined;
}
export interface PageRule {
  what: string;
  item: string;
  show?: string[] | undefined;
  mine?: string | undefined;
  keepMine: number;
  scope: boolean;
  requiredWith?: string | undefined;
}
export interface PageArgs {
  /** snapshot — снимок; inspect — элемент по ref (el); focus — элемент в фокусе (для Enter); logged — есть ли loggedIn; mask — CSS скрытия для скриншота агенту. */
  mode: 'snapshot' | 'inspect' | 'focus' | 'logged';
  snap: number;
  rules: PageRule[];
  /** Основы слов контакта из readScope; null — readScope нет. */
  stems: string[] | null;
  lastN: number;
  chatTitle: string | null;
  commit: (PageTarget & { kind: string })[];
  keyCommit: (PageTarget & { kind: string })[];
  words: { kind: string; source: string }[];
  loggedIn: PageTarget | null;
}
export interface SnapshotResult {
  lines: string[];
  hidden: string[];
  refused: string | null;
  scopeActive: boolean;
  title: string;
  url: string;
}
export interface InspectResult {
  found: boolean;
  role: string;
  name: string;
  commit: string | null;
  editable: boolean;
  fileInput: boolean;
  chat: string;
  drafts: string[];
  url: string;
}

export function pageFn(target: Element | null, a: PageArgs): SnapshotResult | InspectResult | boolean {
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'SVG', 'svg', 'CANVAS', 'VIDEO', 'AUDIO', 'OBJECT', 'EMBED']);
  const BLOCK = new Set(['DIV', 'P', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'ASIDE', 'UL', 'OL', 'LI', 'TABLE', 'TBODY', 'THEAD', 'TR', 'TD', 'TH', 'FORM', 'FIELDSET', 'BLOCKQUOTE', 'PRE', 'NAV', 'MAIN', 'DL', 'DT', 'DD', 'FIGURE', 'FIGCAPTION', 'BR', 'HR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LABEL']);
  const LEAF = new Set(['button', 'link', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'treeitem', 'checkbox', 'radio', 'switch', 'heading', 'clickable']);
  const INTERACTIVE = new Set([...LEAF, 'textbox', 'searchbox', 'combobox', 'listbox', 'slider', 'spinbutton', 'row', 'gridcell']);
  const STRUCT = new Set(['list', 'listitem', 'table', 'navigation', 'main', 'dialog', 'alertdialog', 'form', 'region', 'grid', 'treegrid', 'tree', 'menu', 'menubar', 'tablist', 'toolbar', 'group', 'article', 'complementary', 'banner', 'contentinfo', 'cell', 'columnheader', 'rowheader', 'tabpanel', 'feed', 'log', 'alert', 'status']);
  const clip = (s: string, n: number) => {
    const t = s.replace(/\s+/g, ' ').trim();
    return t.length > n ? `${t.slice(0, n)}…` : t;
  };
  const q = (s: string) => JSON.stringify(s);
  const rx = (p: [string, string] | undefined) => (p ? new RegExp(p[0], p[1]) : null);
  const words = a.words.map((w) => ({ kind: w.kind, re: new RegExp(w.source, 'iu') }));
  const commitRules = a.commit.map((r) => ({ ...r, re: rx(r.name) }));
  const keyRules = a.keyCommit.map((r) => ({ ...r, re: rx(r.name) }));

  const visible = (el: Element): boolean => {
    if (el.getAttribute('aria-hidden') === 'true' || (el as HTMLElement).hidden) return false;
    const cv = (el as HTMLElement & { checkVisibility?: (o: object) => boolean }).checkVisibility;
    return cv ? cv.call(el, { visibilityProperty: true, checkVisibilityCSS: true }) : true;
  };
  const kids = (n: Node): Node[] => {
    const out: Node[] = [];
    const sr = (n as Element).shadowRoot;
    if (sr) out.push(...Array.from(sr.childNodes));
    out.push(...Array.from(n.childNodes));
    return out;
  };
  const editableRoot = (el: Element) => {
    const ce = el.getAttribute('contenteditable');
    return ce !== null && ce !== 'false';
  };
  const roleOf = (el: Element): string | null => {
    const r = el.getAttribute('role');
    if (r && r.trim()) return r.trim().split(/\s+/)[0]!.toLowerCase();
    const t = el.tagName;
    if (t === 'A') return el.hasAttribute('href') ? 'link' : null;
    if (t === 'BUTTON' || t === 'SUMMARY') return 'button';
    if (t === 'INPUT') {
      const ty = ((el as HTMLInputElement).type || 'text').toLowerCase();
      if (ty === 'hidden') return null;
      if (ty === 'button' || ty === 'submit' || ty === 'reset' || ty === 'image') return 'button';
      if (ty === 'checkbox' || ty === 'radio') return ty;
      if (ty === 'range') return 'slider';
      if (ty === 'search') return 'searchbox';
      if (ty === 'number') return 'spinbutton';
      if (ty === 'file') return 'button';
      return 'textbox';
    }
    if (t === 'TEXTAREA') return 'textbox';
    if (t === 'SELECT') return (el as HTMLSelectElement).multiple ? 'listbox' : 'combobox';
    if (t === 'OPTION') return 'option';
    if (/^H[1-6]$/.test(t)) return 'heading';
    if (t === 'IMG') return (el as HTMLImageElement).alt ? 'img' : null;
    if (t === 'UL' || t === 'OL') return 'list';
    if (t === 'LI') return 'listitem';
    if (t === 'TABLE') return 'table';
    if (t === 'TR') return 'row';
    if (t === 'TD') return 'cell';
    if (t === 'TH') return 'columnheader';
    if (t === 'NAV') return 'navigation';
    if (t === 'MAIN') return 'main';
    if (t === 'FORM') return 'form';
    if (t === 'DIALOG') return 'dialog';
    if (editableRoot(el)) return 'textbox';
    return null;
  };

  // ---- редакция: что скрыто, решается один раз до обхода ----
  const titleEl = a.chatTitle ? document.querySelector(a.chatTitle) : null;
  const chat = titleEl ? clip(titleEl.textContent ?? '', 120) : '';
  const words2 = chat.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const scopeActive = !!a.stems && a.stems.length > 0 && !!titleEl && a.stems.every((s) => words2.some((w) => w.startsWith(s)));
  let refused: string | null = null;
  const state = a.rules.map((r) => {
    let items: Element[] = [];
    try {
      items = Array.from(document.querySelectorAll(r.item)).filter((el) => !el.parentElement?.closest(r.item));
    } catch {
      refused = r.what;
    }
    try {
      if (r.requiredWith && !items.length && document.querySelector(r.requiredWith)) refused = r.what;
    } catch {
      refused = r.what;
    }
    let allowed: Element[] = [];
    if (!r.show) {
      if (r.scope && scopeActive) allowed = items.slice(-Math.max(1, a.lastN));
      else if (r.mine) allowed = items.filter((i) => i.matches(r.mine!) || !!i.querySelector(r.mine!)).slice(-r.keepMine);
    }
    return { r, items: new Set(items), allowed: new Set(allowed), hidden: 0 };
  });
  const itemOf = (el: Element) => state.find((s) => s.items.has(el));
  const showLabel = (el: Element, show: string[]) =>
    show
      .map((sel) => clip(el.querySelector(sel)?.textContent ?? '', 80))
      .filter(Boolean)
      .join(' — ');

  /** Текст элемента с учётом редакции и видимости — из него же доступные имена. */
  const textOf = (el: Element): string => {
    const s = itemOf(el);
    if (s && s.r.show) return showLabel(el, s.r.show);
    if (s && !s.allowed.has(el)) return '';
    let out = '';
    for (const c of kids(el)) {
      if (c.nodeType === 3) out += c.textContent ?? '';
      else if (c.nodeType === 1) {
        const e = c as Element;
        if (SKIP.has(e.tagName) || !visible(e)) continue;
        if (e.tagName === 'IMG') out += (e as HTMLImageElement).alt ? ` ${(e as HTMLImageElement).alt} ` : '';
        else out += BLOCK.has(e.tagName) ? ` ${textOf(e)} ` : textOf(e);
      }
    }
    return out.replace(/\s+/g, ' ').trim();
  };
  const nameOf = (el: Element, role: string | null): string => {
    const s = itemOf(el);
    if (s && s.r.show) return showLabel(el, s.r.show);
    if (s && !s.allowed.has(el)) return '';
    const label = el.getAttribute('aria-label');
    if (label && label.trim()) return label.trim();
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      const t = lb
        .split(/\s+/)
        .map((id) => document.getElementById(id))
        .filter((x): x is HTMLElement => !!x)
        .map(textOf)
        .join(' ')
        .trim();
      if (t) return t;
    }
    if (el.matches('input, textarea, select')) {
      const inp = el as HTMLInputElement;
      if (inp.id) {
        const l = document.querySelector(`label[for="${CSS.escape(inp.id)}"]`);
        const t = l ? textOf(l) : '';
        if (t) return t;
      }
      const pl = el.closest('label');
      const t = pl ? textOf(pl) : '';
      if (t) return t;
      if (inp.type === 'submit' || inp.type === 'button' || inp.type === 'reset') return inp.value || (inp.type === 'submit' ? 'Submit' : '');
      if (inp.type === 'file') return 'Choose file';
      const ph = el.getAttribute('placeholder');
      if (ph) return ph;
    }
    if (el.tagName === 'IMG') return (el as HTMLImageElement).alt || '';
    if (role && LEAF.has(role)) {
      const t = textOf(el);
      if (t) return t;
    }
    return (el.getAttribute('title') || el.getAttribute('aria-placeholder') || el.getAttribute('data-placeholder') || el.getAttribute('placeholder') || '').trim();
  };
  const matches = (el: Element, role: string | null, name: string, t: PageTarget & { re?: RegExp | null }) => {
    try {
      if (t.css && !el.matches(t.css)) return false;
    } catch {
      return false;
    }
    if (t.role && role !== t.role) return false;
    if (t.re && !t.re.test(name)) return false;
    return true;
  };
  const search = (el: Element) => el.matches('input[type=search], [role=searchbox], [role=search] *, form[role=search] *');
  const isSubmit = (el: Element) => {
    if (search(el)) return false;
    if (el.tagName === 'BUTTON') return !!(el as HTMLButtonElement).form && (el.getAttribute('type') ?? 'submit').toLowerCase() === 'submit';
    if (el.tagName === 'INPUT') return !!(el as HTMLInputElement).form && ['submit', 'image'].includes((el as HTMLInputElement).type);
    return false;
  };
  const wordKind = (name: string) => words.find((w) => w.re.test(name))?.kind ?? null;
  /** Финальное действие: правило профиля, отправка формы, финальное слово в имени кнопки или ссылки. */
  const commitOf = (el: Element, role: string | null, name: string): string | null => {
    for (const r of commitRules) if (matches(el, role, name, r)) return r.kind;
    if (isSubmit(el)) return wordKind(name) ?? 'submit';
    if (role && (LEAF.has(role) || role === 'row' || role === 'gridcell') && role !== 'heading') return wordKind(name);
    return null;
  };
  const editable = (el: Element) => el.matches('input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]):not([type=file]):not([type=hidden]), textarea, select') || editableRoot(el) || (el as HTMLElement).isContentEditable;
  const drafts = (): string[] =>
    Array.from(document.querySelectorAll('input, textarea, [contenteditable]:not([contenteditable=false])'))
      .filter((e) => visible(e) && !(e as HTMLInputElement).matches('[type=password], [type=hidden], [type=checkbox], [type=radio], [type=submit], [type=button], [type=file]'))
      .map((e) => clip((e as HTMLInputElement).value ?? (e as HTMLElement).innerText ?? '', 2_000))
      .filter(Boolean);
  const describe = (el: Element | null, focus: boolean): InspectResult => {
    const url = location.href;
    if (!el) return { found: false, role: '', name: '', commit: null, editable: false, fileInput: false, chat, drafts: [], url };
    const role = roleOf(el) ?? 'clickable';
    const name = nameOf(el, role);
    let commit = commitOf(el, role, name);
    const ed = editable(el);
    if (focus) {
      // Enter: правило профиля; иначе поле в форме — отправка формы, любое другое поле (и iframe) — отправка сообщения.
      // Поиск — не финальное действие.
      for (const r of keyRules) if (matches(el, role, name, r) || (r.css && el.closest(r.css))) commit = r.kind;
      if (!commit && !search(el)) {
        if ((el as HTMLInputElement).form) commit = 'submit';
        else if (ed || el.tagName === 'IFRAME') commit = 'send';
      }
      document.querySelectorAll('[data-kfocus]').forEach((x) => x.removeAttribute('data-kfocus'));
      el.setAttribute('data-kfocus', '1');
    }
    return { found: true, role, name: clip(name, 150), commit, editable: ed, fileInput: el.matches('input[type=file]'), chat, drafts: drafts(), url };
  };

  if (a.mode === 'logged') {
    const t = a.loggedIn;
    if (!t) return false;
    const re = rx(t.name);
    const pool = t.css ? Array.from(document.querySelectorAll(t.css)) : Array.from(document.querySelectorAll('*'));
    return pool.some((el) => visible(el) && matches(el, roleOf(el), t.role || re ? nameOf(el, roleOf(el)) : '', { ...t, re }));
  }
  if (a.mode === 'inspect') return describe(target, false);
  if (a.mode === 'focus') {
    let el: Element | null = document.activeElement;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    return describe(el && el !== document.body ? el : null, true);
  }

  // ---- снимок ----
  const lines: string[] = [];
  let n = 0;
  let text = '';
  let textDepth = 0;
  let lastHidden: { idx: number; rule: string; count: number } | null = null;
  const emit = (depth: number, line: string) => {
    lines.push(`${'  '.repeat(depth)}- ${line}`);
    lastHidden = null;
  };
  const flush = () => {
    const t = clip(text, 300);
    text = '';
    if (t) emit(textDepth, `text: ${q(t)}`);
  };
  const ref = (el: Element) => {
    const id = `e${++n}`;
    el.setAttribute('data-kref', `${a.snap}:${id}`);
    return id;
  };
  const hide = (depth: number, what: string) => {
    flush();
    if (lastHidden && lastHidden.rule === what) {
      lastHidden.count++;
      lines[lastHidden.idx] = `${'  '.repeat(depth)}- [${lastHidden.count} hidden: ${what}]`;
      return;
    }
    lines.push(`${'  '.repeat(depth)}- [1 hidden: ${what}]`);
    lastHidden = { idx: lines.length - 1, rule: what, count: 1 };
  };
  const pointer = (el: Element) => {
    if ((el as HTMLElement).tabIndex >= 0 && el.hasAttribute('tabindex')) return true;
    const c = getComputedStyle(el).cursor;
    return c === 'pointer' && (!el.parentElement || getComputedStyle(el.parentElement).cursor !== 'pointer');
  };
  const state2 = (el: Element, role: string): string => {
    const out: string[] = [];
    const inp = el as HTMLInputElement;
    if (role === 'textbox' || role === 'searchbox' || role === 'spinbutton' || (role === 'combobox' && el.tagName === 'INPUT')) {
      const v = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' ? inp.value : (el as HTMLElement).innerText;
      if (v) out.push(inp.type === 'password' ? 'value: [password]' : `value: ${q(clip(v, 300))}`);
    }
    if (el.tagName === 'SELECT') {
      const o = (el as HTMLSelectElement).selectedOptions[0];
      if (o) out.push(`selected: ${q(clip(o.textContent ?? '', 80))}`);
    }
    if (inp.checked || el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-selected') === 'true') out.push('[checked]');
    if (inp.disabled || el.getAttribute('aria-disabled') === 'true') out.push('[disabled]');
    const ex = el.getAttribute('aria-expanded');
    if (ex) out.push(ex === 'true' ? '[expanded]' : '[collapsed]');
    return out.length ? ` ${out.join(' ')}` : '';
  };

  const walk = (node: Node, depth: number) => {
    for (const c of kids(node)) {
      if (c.nodeType === 3) {
        const t = c.textContent ?? '';
        if (t.trim()) {
          if (!text) textDepth = depth;
          text += t;
        }
      } else if (c.nodeType === 1) element(c as Element, depth);
    }
  };
  const element = (el: Element, depth: number) => {
    if (SKIP.has(el.tagName) || !visible(el)) return;
    const s = itemOf(el);
    if (s) {
      if (s.r.show) {
        flush();
        s.hidden++;
        emit(depth, `${roleOf(el) ?? 'item'} ${q(showLabel(el, s.r.show))} [${ref(el)}] (rest hidden)`);
        return;
      }
      if (!s.allowed.has(el)) {
        s.hidden++;
        return hide(depth, s.r.what);
      }
    }
    if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
      flush();
      return emit(depth, `iframe ${q(clip(el.getAttribute('title') ?? '', 80))} (content not shown)`);
    }
    if (el.tagName === 'IMG') {
      const alt = (el as HTMLImageElement).alt;
      if (alt) {
        if (alt.length <= 3 && text) text += alt; // эмодзи внутри текста
        else if (alt.trim()) (flush(), emit(depth, `img ${q(clip(alt, 120))}`));
      }
      return;
    }
    let role = roleOf(el);
    if (!role && pointer(el)) role = 'clickable';
    const interactive = !!role && (INTERACTIVE.has(role) || (role === 'listitem' && pointer(el)));
    if (interactive) {
      flush();
      const name = nameOf(el, role);
      const kind = commitOf(el, role, name);
      const level = role === 'heading' ? ` [level ${el.tagName.slice(1) || el.getAttribute('aria-level') || ''}]` : '';
      emit(depth, `${role}${name ? ` ${q(clip(name, 150))}` : ''} [${ref(el)}]${level}${state2(el, role!)}${kind ? ` (final: ${kind} — use browser_commit)` : ''}`);
      if (LEAF.has(role!) || role === 'textbox' || role === 'searchbox' || role === 'combobox') return;
      walk(el, depth + 1);
      flush();
      return;
    }
    if (role === 'heading') {
      flush();
      const t = textOf(el);
      if (t) emit(depth, `heading ${q(clip(t, 200))}`);
      return;
    }
    if (role && STRUCT.has(role)) {
      flush();
      const name = el.getAttribute('aria-label') || '';
      const before = lines.length;
      emit(depth, `${role}${name ? ` ${q(clip(name, 100))}` : ''}:`);
      walk(el, depth + 1);
      flush();
      if (lines.length === before + 1) lines.pop(); // пустой контейнер не показываем
      return;
    }
    const block = BLOCK.has(el.tagName);
    if (block) flush();
    walk(el, depth);
    if (block) flush();
  };

  if (!refused) {
    walk(document.body ?? document.documentElement, 0);
    flush();
  }
  const hidden = state.filter((s) => s.hidden > 0).map((s) => `${s.r.what} (${s.hidden})`);
  return { lines: refused ? [] : lines, hidden, refused, scopeActive, title: document.title, url: location.href };
}
