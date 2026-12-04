// Learn: карточки из Learning/<Deck>/Cards.md (формат плагина Obsidian Spaced Repetition), расписание — FSRS.
// Файл — источник правды для текста карточек; база — только расписание и история ответов.
// Синхронизация ленивая: при каждом запросе сессии перечитываем Cards.md (их единицы, файлы маленькие).
import type { FastifyInstance } from 'fastify';
import { createEmptyCard, fsrs, generatorParameters, Rating, type Card, type Grade } from 'ts-fsrs';
import { z } from 'zod';
import type { LearnCardRow } from './db.ts';

export interface ParsedCard {
  id: string;
  deck: string;
  kind: 'basic' | 'cloze';
  front: string;
  back: string;
}

const CARDS = /^Learning\/([^/]+)\/Cards\.md$/;
const ID = /\s*\^(c-[a-z0-9]{4,16})\s*$/i;
const GAP = /==([^=]+)==/g;
/** Без id карточка всё равно учится: id из текста (правка текста начнёт её заново). */
const hashId = (s: string) => `h-${[...s].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0, 2166136261).toString(36)}`;

/** Карточки одного файла: `A :: B`, `A ::: B` (две стороны), `текст с ==пропуском==`. Остальные строки — заметки, их не трогаем. */
export function parseCards(text: string, deck: string): ParsedCard[] {
  const out: ParsedCard[] = [];
  let fence = false;
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(raw)) fence = !fence;
    if (fence) continue;
    let line = raw.replace(/^\s*(?:[-*+]|\d+\.)\s+/, '').trim();
    if (!line || line.startsWith('#') || line.startsWith('>')) continue;
    const m = ID.exec(line);
    line = line.replace(ID, '').trim();
    const both = line.split(/\s:::\s/);
    const one = line.split(/\s::\s/);
    if (both.length === 2 && both[0] && both[1]) {
      const id = m?.[1]?.toLowerCase() ?? hashId(line);
      out.push({ id, deck, kind: 'basic', front: both[0].trim(), back: both[1].trim() });
      out.push({ id: `${id}-r`, deck, kind: 'basic', front: both[1].trim(), back: both[0].trim() });
    } else if (one.length === 2 && one[0] && one[1]) {
      out.push({ id: m?.[1]?.toLowerCase() ?? hashId(line), deck, kind: 'basic', front: one[0].trim(), back: one[1].trim() });
    } else if (GAP.test(line)) {
      // ponytail: все пропуски строки — одна карточка; отдельная карточка на каждый пропуск, если понадобится
      out.push({ id: m?.[1]?.toLowerCase() ?? hashId(line), deck, kind: 'cloze', front: line.replace(GAP, '[...]'), back: line.replace(GAP, '$1') });
    }
    GAP.lastIndex = 0;
  }
  // один id дважды (скопировал строку) — оставляем первую
  return out.filter((c, i) => out.findIndex((x) => x.id === c.id) === i);
}

const F = fsrs(generatorParameters({ enable_fuzz: true }));
const GRADES: Grade[] = [Rating.Again, Rating.Hard, Rating.Good, Rating.Easy];
const revive = (json: string): Card => {
  const c = JSON.parse(json) as Card & { due: string; last_review?: string };
  return { ...c, due: new Date(c.due), ...(c.last_review && { last_review: new Date(c.last_review) }) };
};

export interface LearnDeps {
  db: {
    learn: {
      sync(path: string, cards: ParsedCard[]): void;
      dropPathsExcept(paths: string[]): void;
      get(id: string): LearnCardRow | null;
      due(until: string): LearnCardRow[];
      fresh(limit: number): LearnCardRow[];
      introducedSince(iso: string): number;
      decks(): { deck: string; total: number; fresh: number }[];
      review(id: string, state: string, due: string, rating: number, ms: number | null, at: string): void;
      markBad(id: string): void;
      reviewsSince(iso: string): { cardId: string; deck: string; front: string; at: string; rating: number; first: boolean }[];
      mature(): { deck: string; n: number }[];
      recent(deck: string | null, since: string): { added: LearnCardRow[]; forgotten: LearnCardRow[] };
    };
    vault: { notes(): { path: string }[] };
    settings: { get(key: string): string | null };
  };
  /** Текст файла vault (null — нет файла или прочитать нельзя). */
  read: (path: string) => { content: string | null; frontmatter: Record<string, unknown> | null } | null;
  /** Плохая карточка → задача Tutor исправить; null — Tutor нет в команде. */
  fixCard: (c: LearnCardRow, note: string) => void;
  now?: () => Date;
}

export function learnService(d: LearnDeps) {
  const now = () => d.now?.() ?? new Date();
  const newPerDay = () => Number(d.db.settings.get('learn.newPerDay') ?? 15) || 15;
  // ponytail: лимит новых — за последние 24 ч, а не с полуночи по поясу; хватает при одной сессии в день
  const room = () => Math.max(0, newPerDay() - d.db.learn.introducedSince(new Date(now().getTime() - 86_400_000).toISOString()));

  function sync(): void {
    const paths = d.db.vault.notes().map((n) => n.path).filter((p) => CARDS.test(p));
    for (const p of paths) {
      const f = d.read(p);
      if (f?.content == null) continue;
      d.db.learn.sync(p, parseCards(f.content, CARDS.exec(p)![1]!));
    }
    d.db.learn.dropPathsExcept(paths);
  }

  /** Язык колоды для озвучки: `lang:` во frontmatter Learning/<Deck>/<Deck>.md. */
  const langOf = (deck: string): string | null => {
    const v = d.read(`Learning/${deck}/${deck}.md`)?.frontmatter?.lang;
    return typeof v === 'string' && /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(v) ? v : null;
  };

  /** Что показать; next — через сколько мс вернётся карточка при каждой из четырёх оценок (подписи кнопок «10m / 3d»). */
  const view = (c: LearnCardRow, at: Date, lang: Map<string, string | null>) => {
    const card = c.state ? revive(c.state) : createEmptyCard(at);
    const r = F.repeat(card, at);
    if (!lang.has(c.deck)) lang.set(c.deck, langOf(c.deck));
    return { id: c.id, deck: c.deck, kind: c.kind, front: c.front, back: c.back, fresh: !c.state, lang: lang.get(c.deck) ?? null, next: GRADES.map((g) => r[g].card.due.getTime() - at.getTime()) };
  };

  return {
    sync,
    /** Сессия: всё, что пора повторить, плюс новые в пределах дневного лимита. */
    today() {
      sync();
      const at = now();
      const lang = new Map<string, string | null>();
      const due = d.db.learn.due(at.toISOString());
      const fresh = d.db.learn.fresh(room());
      const decks = d.db.learn.decks().map((x) => ({ ...x, lang: lang.get(x.deck) ?? langOf(x.deck) }));
      return { cards: [...due, ...fresh].map((c) => view(c, at, lang)), due: due.length, fresh: fresh.length, decks };
    },
    /** Сколько ждёт (для push и брифа), без перечитывания vault. */
    waiting() {
      const due = d.db.learn.due(now().toISOString()).length;
      const fresh = d.db.learn.fresh(room()).length;
      return { due, fresh, total: due + fresh };
    },
    review(id: string, rating: 1 | 2 | 3 | 4, ms: number | null) {
      const c = d.db.learn.get(id);
      if (!c) throw Object.assign(new Error('card not found'), { statusCode: 404 });
      const at = now();
      const next = F.next(c.state ? revive(c.state) : createEmptyCard(at), at, rating as Grade).card;
      d.db.learn.review(id, JSON.stringify(next), next.due.toISOString(), rating, ms, at.toISOString());
      // карточка вернётся в этой же сессии (шаги 1-10 мин) — веб покажет её снова с новыми подписями кнопок
      const r = F.repeat(next, next.due);
      return { id, due: next.due.toISOString(), next: GRADES.map((g) => r[g].card.due.getTime() - next.due.getTime()) };
    },
    bad(id: string, note: string) {
      const c = d.db.learn.get(id);
      if (!c) throw Object.assign(new Error('card not found'), { statusCode: 404 });
      d.db.learn.markBad(id);
      d.fixCard(c, note);
      return { ok: true };
    },
    /**
     * Сводка недели — только код: сколько ответов и дней, доля «вспомнил» среди повторений (не первых показов),
     * по колодам — новые, повторения, точность, сколько держится долго; и что забываю чаще всего.
     */
    week(tz: string) {
      const at = now();
      const rows = d.db.learn.reviewsSince(new Date(at.getTime() - 7 * 86_400_000).toISOString());
      const day = (iso: string) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
      const recall = (list: typeof rows) => {
        const rev = list.filter((r) => !r.first);
        return rev.length ? Math.round((rev.filter((r) => r.rating >= 3).length / rev.length) * 100) : null;
      };
      const mature = new Map(d.db.learn.mature().map((m) => [m.deck, m.n]));
      const decks = [...new Set(rows.map((r) => r.deck))].sort().map((deck) => {
        const list = rows.filter((r) => r.deck === deck);
        return { deck, fresh: list.filter((r) => r.first).length, reviews: list.filter((r) => !r.first).length, recall: recall(list), mature: mature.get(deck) ?? 0 };
      });
      const misses = new Map<string, { front: string; deck: string; n: number }>();
      for (const r of rows) if (r.rating === 1) misses.set(r.cardId, { front: r.front, deck: r.deck, n: (misses.get(r.cardId)?.n ?? 0) + 1 });
      return {
        answers: rows.length,
        days: new Set(rows.map((r) => day(r.at))).size,
        recall: recall(rows),
        decks,
        hardest: [...misses.values()].filter((m) => m.n >= 2).sort((a, b) => b.n - a.n).slice(0, 5),
      };
    },
    /** Для инструмента Tutor learn_recent. */
    recent(deck: string | null, days: number) {
      const since = new Date(now().getTime() - days * 86_400_000).toISOString();
      const r = d.db.learn.recent(deck, since);
      const line = (c: LearnCardRow) => `- [${c.deck}] ${c.front} :: ${c.back} ^${c.id}`;
      return {
        added: r.added.length,
        forgotten: r.forgotten.length,
        text: [`New in the last ${days} days:`, ...r.added.map(line).slice(0, 60), '', 'Forgotten twice or more:', ...r.forgotten.map(line).slice(0, 40)].join('\n'),
      };
    },
  };
}
export type LearnService = ReturnType<typeof learnService>;

export function learnRoutes(app: FastifyInstance, s: LearnService, tz: () => string) {
  app.get('/learn/today', async () => s.today());
  app.get('/learn/week', async () => s.week(tz()));
  // Home: сколько ждёт, без перечитывания vault
  app.get('/learn/waiting', async () => s.waiting());
  app.post('/learn/review', async (req) => {
    const b = z.object({ id: z.string().max(64), rating: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]), ms: z.number().int().min(0).max(3_600_000).nullable().optional() }).parse(req.body);
    return s.review(b.id, b.rating, b.ms ?? null);
  });
  app.post('/learn/cards/:id/bad', async (req) => s.bad(z.object({ id: z.string().max(64) }).parse(req.params).id, z.object({ note: z.string().max(500).optional() }).parse(req.body ?? {}).note ?? ''));
}
