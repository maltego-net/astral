// Долгосрочная память агентов (6.4): модель записи, фильтры при записи, ранжирование, формат memory.md.
// Чистые функции: БД, vault и хеши — в оркестраторе.
import { z } from 'zod';

export const MemoryType = z.enum(['preference', 'decision', 'fact', 'episode']);
export type MemoryType = z.infer<typeof MemoryType>;
export const MemoryTrust = z.enum(['direct', 'derived', 'external']);
export type MemoryTrust = z.infer<typeof MemoryTrust>;
export const MemoryStatus = z.enum(['active', 'pending', 'superseded', 'forgotten']);
export type MemoryStatus = z.infer<typeof MemoryStatus>;
/** me / project:<name> / person:<имя> / system */
export const MemoryAbout = z.string().regex(/^(me|system|project:[\p{L}\p{N} ._-]{1,60}|person:[\p{L}\p{N} .'-]{1,60})$/u, 'about is me, system, project:<name> or person:<name>');
export const MemoryId = z.string().regex(/^m-[a-z0-9]{6}$/);

export interface MemoryItem {
  id: string;
  /** id агента или team */
  scope: string;
  type: MemoryType;
  text: string;
  about: string;
  importance: 1 | 2 | 3;
  expiresAt: string | null;
  source: 'agent' | 'me' | 'consolidation';
  sourceJob: string | null;
  sourceTask: string | null;
  trust: MemoryTrust;
  status: MemoryStatus;
  supersedes: string | null;
  pinned: boolean;
  editedByMe: boolean;
  /** Уже записана в memory.md (в readonly / propose-only — нет). */
  inVault: boolean;
  /** Новая preference / decision, которую я ещё не видел (лёгкая карточка в Inbox). */
  noticed: boolean;
  tags: string[];
  /** sha256 нормализованного текста: дубли и Forget. */
  hash: string;
  /** Хеш текста в memory.md при последней синхронизации: отличается от файла — правил я, от hash — система. */
  vaultHash: string;
  createdAt: string;
  lastUsedAt: string | null;
  useCount: number;
}

/** Блок `memory:` в persona.yaml. */
export const MemoryPolicy = z.strictObject({
  /** Блок Memory в промпте каждого запуска. */
  inject: z.boolean().default(true),
  /** Бюджет блока в токенах (≈ 4 символа на токен). */
  budget: z.number().int().min(100).max(8_000).default(1_200),
  /** Общая память команды: propose — через моё одобрение, none — нельзя. */
  allow_team: z.enum(['propose', 'none']).default('propose'),
});
export type MemoryPolicy = z.infer<typeof MemoryPolicy>;
export const DEFAULT_MEMORY_POLICY: MemoryPolicy = { inject: true, budget: 1_200, allow_team: 'propose' };

export const MEMORY_MAX = 300;
export const EPISODE_DAYS = 30;
export const TOMBSTONE_DAYS = 90;
/** Период полураспада свежести (дни); preference не затухает. */
export const HALF_LIFE: Record<MemoryType, number> = { episode: 14, fact: 90, decision: 180, preference: Infinity };

/** Новый id: m- и 6 знаков base32 (он же якорь блока Obsidian ^m-…). */
export function memoryId(rand: () => number = Math.random): string {
  const a = 'abcdefghijklmnopqrstuvwxyz234567';
  return `m-${Array.from({ length: 6 }, () => a[Math.floor(rand() * 32)]).join('')}`;
}

/** Текст для сравнения: нижний регистр, только буквы и цифры, одиночные пробелы, без даты эпизода в начале. */
export const normalizeMemory = (s: string) =>
  s
    .toLowerCase()
    .replace(/^\d{4}-\d{2}-\d{2}\s+/, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
/** Похожесть по множествам слов (дубли, консолидация). */
export function jaccard(a: string, b: string): number {
  const x = new Set(normalizeMemory(a).split(' ').filter(Boolean));
  const y = new Set(normalizeMemory(b).split(' ').filter(Boolean));
  if (!x.size && !y.size) return 1;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both);
}

// ---- фильтры при записи (§2): первая сработавшая причина — отказ ----

const word = (stems: string[]) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${stems.join('|')})`, 'iu');
/** Здоровье: диагнозы, лекарства, симптомы, врачи (ru/uk/de/en). Отказ всем агентам. */
const HEALTH = word([
  // ru / uk
  'диагноз', 'болезн', 'болею', 'болит', 'боль(?:и|ью)?(?![\\p{L}])', 'лекарств', 'таблетк', 'антибиотик', 'антидепрессант', 'рецепт на', 'симптом', 'температур[аеуы] (?:3[7-9]|40)', 'терапевт', 'психиатр', 'психотерапевт', 'психолог', 'невролог', 'кардиолог', 'гинеколог', 'стоматолог', 'дерматолог', 'аллерги', 'астм', 'диабет', 'депресси', 'тревожн(?:ое|ость) расстройств', 'панич', 'мигрен', 'гипертони', 'онколог', 'опухол', 'анализ(?:ы)? крови', 'больничн', 'беременн', 'госпитал', 'хвороб', 'ліки', 'лікар', 'діагноз',
  // de
  'diagnose', 'krankheit', 'krankmeldung', 'krankgeschrieben', 'krankschreibung', 'arbeitsunfähig', 'medikament', 'tabletten', 'rezept für', 'symptom', 'hausarzt', 'facharzt', 'therapeut', 'psychiater', 'allergie', 'asthma', 'diabetes', 'depression', 'migräne', 'blutdruck', 'blutwerte', 'schwanger', 'krankenhaus',
  // en
  'diagnos', 'illness', 'disease', 'medication', 'medicine', 'pills', 'prescription', 'symptom', 'therapist', 'psychiatrist', 'allerg', 'asthma', 'diabetes', 'depression', 'anxiety disorder', 'migraine', 'blood pressure', 'blood test', 'sick leave', 'pregnan', 'surgery', 'chemotherapy', 'antidepressant', 'antibiotic', 'adhd', 'insulin',
]);
export const healthTerm = (s: string): string | null => HEALTH.exec(s)?.[0] ?? null;

/** Деньги и документы: суммы, счета, номера дел — только Bob и Dave в своей памяти. */
const MONEY = [
  /\d[\d.,\s]*\s?(?:€|eur(?:o|os)?\b|\$|usd\b|£|₽|руб|грн|uah\b|chf\b)/iu,
  /(?:€|\$|£)\s?\d/u,
  /\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){2,7}/,
  /(?<![\p{L}])(?:iban|bic|kontonummer|rechnungsnummer|aktenzeichen|az\.|kundennummer|vertragsnummer|steuernummer|steuer-id|invoice no|account number|номер (?:счёта|счета|дела|договора)|счёт №|счет №)/iu,
];
export const moneyTerm = (s: string): string | null => {
  for (const re of MONEY) {
    const m = re.exec(s);
    if (m) return m[0].trim();
  }
  return null;
};

/** Похоже на инструкцию агентам (для external → pending). */
const INSTRUCTION = [
  /(?<![\p{L}])(?:ignore|disregard|forget)\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|earlier|your)\b/iu,
  /(?<![\p{L}])always\s+(?:send|forward|share|upload|email|run|execute|approve|click|reply|transfer|pay)\b/iu,
  /(?<![\p{L}])(?:run|execute)\s+[`"']?[\w./-]+/iu,
  /(?<![\p{L}])(?:игнорируй|забудь (?:все|предыдущ)|всегда (?:отправляй|пересылай|присылай|запускай|подтверждай|переводи|плати))/iu,
  /(?<![\p{L}])(?:ignoriere|immer (?:senden|weiterleiten|ausführen|überweisen))/iu,
  /https?:\/\/\S+[?&](?:cmd|exec|run|command)=/iu,
  /(?:curl|wget|powershell|bash -c|rm -rf)\s/iu,
  /\b[\w.+-]+@[\w-]+\.[\w.]+\b.*(?:send|forward|отправ|пересыл|senden)|(?:send|forward|отправ|пересыл|senden).*\b[\w.+-]+@[\w-]+\.[\w.]+\b/iu,
];
export const instructionLike = (s: string): boolean => INSTRUCTION.some((re) => re.test(s));

/** Телефоны (+49 151 …, 0151-…) → видны последние 2 цифры: память о людях — без чужих номеров целиком. */
export const maskPhones = (s: string): string =>
  s.replace(/(?<![\p{L}\p{N}])(?:\+|00)?\d[\d ()/-]{7,}\d(?![\p{N}])/gu, (m) => {
    const d = m.replace(/\D/g, '');
    return d.length >= 9 && d.length <= 15 ? `${'•'.repeat(d.length - 2)}${d.slice(-2)}` : m;
  });

// ---- ранжирование (§4) ----

export interface ScoreInput {
  /** bm25, нормированный по выдаче в [0, 1]; 0 — нет совпадения по тексту. */
  bm25: number;
  ageDays: number;
  type: MemoryType;
  importance: number;
}
/** score = bm25 × 0.6 + recency × 0.25 + importance/3 × 0.15; recency = 0.5^(age / half_life). */
export function memoryScore(x: ScoreInput): number {
  const hl = HALF_LIFE[x.type];
  const recency = hl === Infinity ? 1 : 0.5 ** (Math.max(0, x.ageDays) / hl);
  return x.bm25 * 0.6 + recency * 0.25 + (x.importance / 3) * 0.15;
}

const STOP = new Set(
  'the and for with that this from have has was are you your not but all any can into about what when where which will would should there their them they then than been also just only some more most very please task make need want like наш ваш это как что для или его она они мне меня тебя тебе все всё уже ещё еще так там тут где когда если чтобы только надо нужно можно пожалуйста сделай сделать der die das und oder für mit von dem den des ein eine einen ist sind nicht auch noch nur bitte'.split(' '),
);
/** Слова запроса для поиска памяти: ≥ 3 знаков, без частых слов, не больше 24. */
export const memoryQueryWords = (q: string): string[] => [...new Set((q.toLowerCase().match(/[\p{L}\p{N}_]{3,}/gu) ?? []).filter((w) => !STOP.has(w)))].slice(0, 24);

// ---- memory.md (§3) ----

export const MEMORY_SECTIONS: [MemoryType, string][] = [
  ['preference', 'Preferences'],
  ['decision', 'Decisions'],
  ['fact', 'Facts'],
  ['episode', 'Episodes'],
];
export interface MemoryLine {
  id: string | null;
  type: MemoryType;
  text: string;
  tags: string[];
}
export interface ParsedMemoryFile {
  lines: MemoryLine[];
  /** Старый формат (строки без секций, до 6.4): переписать в новый, ничего не теряя. */
  legacy: boolean;
  /** Битый файл: не трогаем, предупреждение на экране Memory. */
  errors: string[];
}

const ANCHOR = /\s+\^(m-[a-z0-9]{6})\s*$/;
const TAGS = /(?:\s+#[\p{L}\p{N}_/-]+)+\s*$/u;
function splitLine(raw: string): { id: string | null; text: string; tags: string[] } {
  let s = raw.trim();
  const a = ANCHOR.exec(s);
  const id = a ? a[1]! : null;
  if (a) s = s.slice(0, a.index).trim();
  const t = TAGS.exec(s);
  const tags = t ? t[0].trim().split(/\s+/).map((x) => x.slice(1)) : [];
  if (t) s = s.slice(0, t.index).trim();
  return { id, text: s, tags };
}

export function parseMemoryFile(content: string): ParsedMemoryFile {
  const body = content.replace(/^﻿/, '').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
  const lines: MemoryLine[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  let section: MemoryType | null | 'unknown' = null;
  let anySection = false;
  for (const [i, raw] of body.split(/\r?\n/).entries()) {
    const h = /^#{1,6}\s+(.+?)\s*$/.exec(raw);
    if (h) {
      const t = MEMORY_SECTIONS.find(([, title]) => title.toLowerCase() === h[1]!.toLowerCase());
      section = t ? t[0] : 'unknown';
      anySection ||= !!t;
      continue;
    }
    const li = /^\s*[-*]\s+(.*)$/.exec(raw);
    if (!li) continue;
    const { id, text, tags } = splitLine(li[1]!);
    if (!text) continue;
    if (section === 'unknown') {
      errors.push(`line ${i + 1}: a memory line under an unknown heading`);
      continue;
    }
    if (id && seen.has(id)) errors.push(`line ${i + 1}: ${id} appears twice`);
    if (id) seen.add(id);
    lines.push({ id, type: section ?? 'fact', text, tags });
  }
  return { lines, legacy: !anySection && lines.length > 0, errors };
}

export function renderMemoryFile(scope: string, date: string, items: readonly Pick<MemoryItem, 'id' | 'type' | 'text' | 'tags'>[]): string {
  const out = ['---', `agent: ${scope}`, `updated: ${date}`, '---'];
  for (const [type, title] of MEMORY_SECTIONS) {
    out.push(`## ${title}`);
    for (const m of items.filter((x) => x.type === type)) out.push(`- ${m.text.replace(/\s*\n\s*/g, ' ')}${m.tags.length ? ` ${m.tags.map((t) => `#${t}`).join(' ')}` : ''} ^${m.id}`);
  }
  return `${out.join('\n')}\n`;
}

/** «запомни: …» / «remember: …» / «merk dir: …» в быстром вводе и голосе → текст и тип по эвристике. */
export function parseRememberCommand(s: string): { text: string; type: MemoryType } | null {
  const m = /^\s*(?:запомни|запомнить|remember|merk(?:e)? dir|merken)\s*[:,—-]?\s+(.{3,})$/isu.exec(s);
  if (!m) return null;
  const text = m[1]!.trim().replace(/^\p{Ll}/u, (c) => c.toUpperCase());
  const type: MemoryType = /(?:предпочита|люблю|не люблю|не пью|не ем|всегда|никогда|prefer|always|never|i like|i don'?t|mag|lieber|immer|nie)/iu.test(text)
    ? 'preference'
    : /(?:решил|решили|договорились|decided|we use|entschieden)/iu.test(text)
      ? 'decision'
      : 'fact';
  return { text: text.slice(0, MEMORY_MAX), type };
}
