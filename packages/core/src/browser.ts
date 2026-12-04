// Робот-браузер (6.2): профили сайтов, словарь финальных слов, права персоны, readScope.
// Чистые функции и схемы: читают файлы и ходят в браузер browserd и оркестратор, здесь только правила.
import { z } from 'zod';

export const SiteId = z.string().regex(/^[a-z][a-z0-9-]{0,30}$/);
/** Ссылка на элемент последнего снимка: e42. */
export const BrowserRef = z.string().regex(/^e\d{1,5}$/, 'ref looks like e42 (from the last browser_snapshot)');

/** `/regex/flags` или точная строка без учёта регистра. */
export const Pattern = z.string().min(1).max(300);
export function toRegExp(p: string): RegExp {
  const m = /^\/(.+)\/([a-z]*)$/s.exec(p);
  if (m) return new RegExp(m[1]!, [...new Set(`${m[2]}u`)].join(''));
  return new RegExp(`^${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'iu');
}

/** Элемент страницы: CSS или роль + доступное имя (как их видит снимок). */
const TargetShape = { css: z.string().min(1).max(300).optional(), role: z.string().min(1).max(40).optional(), name: Pattern.optional() };
const hasWhere = (t: { css?: string | undefined; role?: string | undefined }) => !!(t.css || t.role);
export const Target = z.strictObject(TargetShape).refine(hasWhere, 'css or role is required');
export type Target = z.infer<typeof Target>;

const Kind = z.string().regex(/^[a-z_]{1,40}$/);
export const CommitRule = z.union([
  z.strictObject({ ...TargetShape, kind: Kind }).refine(hasWhere, 'css or role is required'),
  z.strictObject({ key: z.literal('Enter'), in: Target, kind: Kind }),
]);
export type CommitRule = z.infer<typeof CommitRule>;

/**
 * Что агент не видит. item — CSS одного элемента (строка списка, сообщение, тело письма).
 * show — у строки видно только первое совпадение каждого селектора (имя, тема); остального нет.
 * Без show элемент скрыт целиком, кроме: mine — последние keepMine своих; scope — readScope на открытый чат (последние N).
 * requiredWith — если на странице есть этот CSS, item обязан найтись: иначе снимок не отдаётся (сайт поменял разметку).
 */
export const RedactRule = z.strictObject({
  what: z.string().min(1).max(60),
  item: z.string().min(1).max(300),
  show: z.array(z.string().min(1).max(200)).max(4).optional(),
  mine: z.string().min(1).max(200).optional(),
  keepMine: z.number().int().min(0).max(20).default(5),
  scope: z.boolean().default(false),
  requiredWith: z.string().min(1).max(200).optional(),
});
export type RedactRule = z.infer<typeof RedactRule>;

/** config/browser-sites/<id>.yaml */
export const SiteProfile = z.strictObject({
  id: SiteId,
  name: z.string().min(1).max(40),
  /** Куда можно переходить (и поддомены). Пусто — сайт не настроен. */
  domains: z.array(z.string().regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/)).max(20),
  start: z.url({ protocol: /^https$/ }).optional(),
  /** Есть на странице — я залогинен. */
  loggedIn: Target.optional(),
  /** Заголовок открытого чата или письма: с ним сверяется readScope. */
  chatTitle: z.string().min(1).max(200).optional(),
  commit: z.array(CommitRule).default([]),
  redact: z.array(RedactRule).default([]),
  notes: z.string().max(2_000).default(''),
});
export type SiteProfile = z.infer<typeof SiteProfile>;

/** config/browser-commit-words.yaml: вид → слова по языкам. pay и delete_account запрещены совсем. */
export const CommitWords = z.record(z.string().regex(/^[a-z_]+$/), z.record(z.string(), z.array(z.string().min(1).max(60))));
export type CommitWords = z.infer<typeof CommitWords>;

/** Вид → регулярка «целое слово» (кириллица тоже: \b её не видит). Порядок важен: delete_account раньше delete. */
export function commitPatterns(words: CommitWords): { kind: string; source: string }[] {
  const esc = (w: string) => w.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+').replace(/ß/g, '(?:ß|ss)'); // ß в верхнем регистре — SS
  return Object.entries(words)
    .map(([kind, langs]) => ({ kind, list: Object.values(langs).flat() }))
    .sort((a, b) => Number(b.kind.includes('_')) - Number(a.kind.includes('_')))
    .map(({ kind, list }) => ({ kind, source: `(?<![\\p{L}\\p{N}])(?:${list.map(esc).join('|')})(?![\\p{L}\\p{N}])` }));
}
export const commitKind = (name: string, patterns: { kind: string; source: string }[]): string | null =>
  patterns.find((p) => new RegExp(p.source, 'iu').test(name))?.kind ?? null;

/** Финальные действия, которых нет до этапа 7. */
export const DENIED_COMMITS = new Set(['pay', 'delete_account']);

/** Права персоны: блок `browser:` в persona.yaml. */
export const BrowserPolicy = z.strictObject({
  sites: z.array(SiteId).min(1),
  maxStepsPerTask: z.number().int().min(1).max(300).default(60),
  maxMinutesPerTask: z.number().int().min(1).max(120).default(15),
});
export type BrowserPolicy = z.infer<typeof BrowserPolicy>;

export const BROWSER_LIMITS = { snapshots: 25, screenshots: 5, commits: 10, concurrent: 2, snapshotChars: 25_000, lastMine: 5 } as const;

/** Разрешение прочитать один чат или письма одного человека. Ставит только моя фраза, не агент. */
export interface ReadScope {
  contact: string;
  lastN: number;
}

const SCOPE_PATTERNS = [
  /что\s+(?:мне\s+)?(?:ответил[аи]?|написал[аи]?|пишет|прислал[аи]?)\s+(.+)/iu,
  /(?:прочитай|прочти|посмотри|покажи|открой)\s+(?:мне\s+)?(?:чат|переписку|сообщения|диалог)\s+с\s+(.+)/iu,
  /(?:письм[оа]|почт[ау]|сообщения)\s+от\s+(.+)/iu,
  /what\s+(?:did|has)\s+(.+?)\s+(?:repl(?:y|ied)|answer(?:ed)?|wr(?:ite|itten)|sa(?:y|id)|sen[dt])/iu,
  /(?:read|check|show)\s+(?:me\s+)?(?:my\s+)?(?:the\s+)?(?:chat|messages|conversation)\s+with\s+(.+)/iu,
  /(?:e-?mails?|mails?|messages)\s+from\s+(.+)/iu,
  /was\s+hat\s+(.+?)\s+(?:geantwortet|geschrieben|gesagt|geschickt)/iu,
  /(?:lies|zeig)\s+(?:mir\s+)?(?:den\s+)?(?:chat|nachrichten|verlauf)\s+mit\s+(.+)/iu,
  /(?:e-?mails?|mails?|nachrichten)\s+von\s+(.+)/iu,
];

/** «Что ответил Никита?» → { contact: 'Никита', lastN: 20 }; ничего похожего — null. */
export function parseReadScope(text: string): ReadScope | null {
  for (const re of SCOPE_PATTERNS) {
    const m = re.exec(text);
    if (!m) continue;
    const contact = m[1]!
      .split(/[?!.,;:\n]|\s(?:в|во|по|на|in|im|on|auf|bei|from|von)\s/iu)[0]!
      .trim()
      .split(/\s+/)
      .slice(0, 3)
      .join(' ');
    if (!contact || contact.length > 60) continue;
    const n = /(?:последни[ех]|last|letzten)\s+(\d{1,3})/iu.exec(text)?.[1];
    return { contact, lastN: Math.min(50, Math.max(1, n ? Number(n) : 20)) };
  }
  return null;
}

/** Основы слов контакта: «Никитой» → «никит», «маме» → «мам»; заголовок чата должен начинаться с каждой. */
export const scopeStems = (contact: string): string[] =>
  contact
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map((w) => (w.length > 4 ? w.slice(0, Math.max(3, w.length - 2)) : w.slice(0, Math.max(3, w.length - 1))));
export const scopeMatches = (stems: string[], title: string): boolean => {
  const words = title.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return stems.length > 0 && stems.every((s) => words.some((w) => w.startsWith(s)));
};

/** Хост в списке доменов профиля (сам домен или поддомен). */
export const hostAllowed = (host: string, domains: readonly string[]): boolean => {
  const h = host.toLowerCase().replace(/\.$/, '');
  return domains.some((d) => h === d || h.endsWith(`.${d}`));
};

/** Адреса, куда браузер не ходит никогда: loopback, LAN, tailnet, link-local, ULA (страховка до nftables). */
export function privateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (/(^|\.)(localhost|local|lan|home|internal|fritz\.box|ts\.net|home\.arpa)$/.test(h)) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
  }
  if (h.includes(':')) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h);
    if (mapped) return privateHost(mapped[1]!);
    return h === '::' || h === '::1' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h);
  }
  // целое число / hex вместо IPv4 (http://2130706433/) — не пускаем
  return /^(0x[0-9a-f]+|\d+)$/.test(h);
}
