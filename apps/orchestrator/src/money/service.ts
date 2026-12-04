// Acc (5.7): учёт трат в центах. Мой быстрый ввод — сразу в учёт; предложения Acc и строки выписки — черновики до Accept.
// Принятая запись — строка в AI/Logs/Money Log.md (пишет система). Неделя и лимиты — код; суммы в чужие промпты не уходят.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { MONEY_TAGS, TeamTools, addDays, formatEur, logEur, logLine, normalizeMerchant, parseAmount, parseMoneyLine, toLocal, weekOf } from '@kityz/core';
import type { Db, MoneyCategory, MoneyEntry, NewMoneyEntry } from '../db.ts';
import type { PushMessage } from '../push.ts';
import type { VaultStore } from '../vault/store.ts';
import { fromCsv, ownTransfer, parseN26 } from './csv.ts';
import { type Statement, parseStatement, pdfText } from './pdf.ts';

export const MONEY_LOG = 'AI/Logs/Money Log.md';
const fail = (message: string, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const MAX_ENTRY = 10_000_00;

export interface MoneySettings {
  /** 1 = понедельник … 7 = воскресенье. */
  weekStart: number;
  /** Получатели-«я» в выписке: переводы между своими счетами — не траты. */
  ownNames: string[];
}
const DEFAULT_SETTINGS: MoneySettings = { weekStart: 1, ownNames: [] };

const shiftYm = (ym: string, n: number) => {
  const [y, m] = ym.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
};

export interface MoneyDeps {
  db: Db;
  store: VaultStore | null;
  tz: () => string;
  notify: (m: PushMessage) => Promise<number> | void;
  broadcast: (type: string, data: unknown) => void;
  now?: () => number;
  /** Official rates, date → units of `currency` per 1 EUR. Default: NBU. */
  fx?: (currency: string, from: string, to: string) => Promise<Map<string, number>>;
}

/** NBU official EUR rate for every day in the range (one request). */
export async function nbuRates(currency: string, from: string, to: string): Promise<Map<string, number>> {
  if (currency !== 'UAH') throw new Error(`no rates for ${currency}`);
  const ymd = (s: string) => s.replaceAll('-', '');
  const r = await fetch(`https://bank.gov.ua/NBU_Exchange/exchange_site?start=${ymd(addDays(from, -7))}&end=${ymd(to)}&valcode=eur&sort=exchangedate&order=asc&json`, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
  if (!r?.ok) throw Object.assign(new Error('NBU rates are not reachable: try again later'), { statusCode: 502 });
  const rows = (await r.json()) as { exchangedate: string; rate: number }[];
  return new Map(rows.map((x) => [x.exchangedate.replace(/^(\d\d)\.(\d\d)\.(\d{4})$/, '$3-$2-$1'), x.rate]));
}

export interface WeekView {
  from: string;
  to: string;
  daysLeft: number;
  categories: { id: string; label: string; spent: number; limit: number | null }[];
  spent: number;
  limit: number | null;
}

const cents = (v: number | string | undefined): number | null => (v === undefined ? null : typeof v === 'number' ? Math.round(v * 100) : parseAmount(v));

export function moneyService(d: MoneyDeps) {
  const now = d.now ?? Date.now;
  const today = () => toLocal(now(), d.tz()).date;
  const settings = (): MoneySettings => ({ ...DEFAULT_SETTINGS, ...(JSON.parse(d.db.settings.get('money') ?? '{}') as Partial<MoneySettings>) });
  const categories = () => d.db.money.categories();
  const changed = (e?: MoneyEntry | null) => d.broadcast('money.updated', e ?? null);
  const label = (id: string) => d.db.money.category(id)?.label ?? id;

  /** Тег, правило магазина, ключевые слова категорий — по порядку; не нашлось — other. Правило — раньше Acc. */
  function categorize(merchant: string, text: string, hashtags: string[] = []): { category: string; tag: string | null; space: string; by: 'tag' | 'rule' | 'keyword' | 'unknown' } {
    const cats = categories();
    const space = (id: string) => cats.find((c) => c.id === id)?.space ?? 'weekly';
    const tag = hashtags.find((h) => (MONEY_TAGS as readonly string[]).includes(h)) ?? null;
    const byTag = cats.find((c) => hashtags.includes(c.id) || hashtags.includes(c.label.toLowerCase()));
    if (byTag) return { category: byTag.id, tag, space: byTag.space, by: 'tag' };
    const rule = d.db.money.rule(normalizeMerchant(merchant || text));
    if (rule) return { category: rule.category, tag: tag ?? rule.tag, space: space(rule.category), by: 'rule' };
    const words = `${merchant} ${text}`.toLowerCase().split(/[^\p{L}\d]+/u).filter(Boolean);
    const kw = cats.find((c) => c.keywords.some((k) => words.includes(k.toLowerCase())));
    if (kw) return { category: kw.id, tag, space: kw.space, by: 'keyword' };
    return { category: 'other', tag, space: space('other'), by: 'unknown' };
  }

  const span = (ym: string) => {
    const [y, m] = ym.split('-').map(Number) as [number, number];
    return { from: `${ym}-01`, to: `${ym}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}` };
  };
  /** Spent and income of a month, spending by category (own transfers excluded). */
  function totals(ym: string) {
    const rows = d.db.money.list({ ...span(ym), status: 'accepted' });
    const byCategory: Record<string, number> = {};
    let spent = 0;
    for (const e of rows)
      if (e.direction === 'out' && e.space !== 'savings') {
        spent += e.amountEurCents;
        byCategory[e.category] = (byCategory[e.category] ?? 0) + e.amountEurCents;
      }
    const byAccount: Record<string, number> = {};
    for (const e of rows) if (e.direction === 'out' && e.space !== 'savings' && e.account) byAccount[e.account] = (byAccount[e.account] ?? 0) + e.amountEurCents;
    return { spent, income: -rows.filter((e) => e.direction === 'in' && e.space !== 'savings').reduce((n, e) => n + e.amountEurCents, 0), byCategory, byAccount };
  }

  function log(what: string, details: string, src: string) {
    try {
      d.store?.append(MONEY_LOG, logLine(toLocal(now(), d.tz()), what, details, src), 'system');
    } catch {
      // ponytail: vault недоступен — запись в БД остаётся, строки лога нет; без очереди повторов
    }
  }
  const logEntry = (e: MoneyEntry, src: string) => log(e.direction === 'in' ? 'income' : e.amountCents < 0 ? 'refund' : 'spend', `${logEur(Math.abs(e.amountEurCents))} ${e.category} — ${e.merchant || '—'}${e.tag ? ` (${e.tag})` : ''}`, src);

  function week(date = today()): WeekView {
    const { from, to } = weekOf(date, settings().weekStart);
    const rows = d.db.money.list({ from, to, status: 'accepted' }).filter((e) => e.space === 'weekly' && e.direction === 'out');
    const cats = categories().filter((c) => c.space === 'weekly');
    const by = cats.map((c) => ({ id: c.id, label: c.label, spent: rows.filter((e) => e.category === c.id).reduce((n, e) => n + e.amountEurCents, 0), limit: c.weeklyLimitCents }));
    const limits = cats.map((c) => c.weeklyLimitCents).filter((x): x is number => x !== null);
    const dayN = (x: string) => Date.parse(`${x}T12:00:00Z`) / 86_400_000;
    return { from, to, daysLeft: Math.max(0, Math.round(dayN(to) - dayN(date))), categories: by, spent: rows.reduce((n, e) => n + e.amountEurCents, 0), limit: limits.length ? limits.reduce((a, b) => a + b, 0) : null };
  }

  /** 80 % и 100 % недельного лимита категории — пуш не чаще раза в день; итог недели ≥ 100 % — один раз за неделю. */
  function alerts(e: MoneyEntry) {
    if (e.space !== 'weekly' || e.direction !== 'out' || e.amountCents <= 0) return;
    const w = week(e.date >= weekOf(today(), settings().weekStart).from ? today() : e.date);
    const c = w.categories.find((x) => x.id === e.category);
    const t = today();
    if (c?.limit) {
      const level = c.spent >= c.limit ? 100 : c.spent >= c.limit * 0.8 ? 80 : 0;
      const key = `money.alert.${c.id}`;
      const [day, was] = (d.db.settings.get(key) ?? '').split(':');
      if (level && !(day === t && Number(was) >= level)) {
        d.db.settings.set(key, `${t}:${level}`);
        void d.notify({ title: level === 100 ? `${c.label}: limit reached` : `${c.label}: 80 % of the week`, body: `${c.label}: ${formatEur(c.spent)} / ${formatEur(c.limit)} this week`, url: '/#/money', tag: `money-${c.id}`, kind: 'agent' });
      }
    }
    if (w.limit && w.spent >= w.limit && d.db.settings.get('money.alert.week') !== w.from) {
      d.db.settings.set('money.alert.week', w.from);
      void d.notify({ title: 'Weekly limit reached', body: `This week: ${formatEur(w.spent)} / ${formatEur(w.limit)}. Stop non-essential spending until ${w.to.slice(8)}.${w.to.slice(5, 7)}.`, url: '/#/money', tag: 'money-week', kind: 'agent' });
    }
  }

  /** Принять: правка (категория, тег, сумма, дата), правило «магазин → категория», строка лога, пересчёт недели. */
  function accept(id: string, edit: { category?: string | undefined; tag?: string | null | undefined; amount?: string | number | undefined; date?: string | undefined } = {}, src?: string | null): MoneyEntry {
    const e = d.db.money.get(id);
    if (!e) throw fail('entry not found', 404);
    if (e.status !== 'draft') throw fail(`already ${e.status}`, 409);
    if (edit.category && !d.db.money.category(edit.category)) throw fail(`unknown category ${edit.category}`);
    const amount = edit.amount !== undefined ? cents(edit.amount) : null;
    if (edit.amount !== undefined && amount === null) throw fail('cannot read the amount');
    const category = edit.category ?? e.category;
    const tag = edit.tag !== undefined ? edit.tag || null : e.tag;
    const mine = (edit.category !== undefined && edit.category !== e.category) || (edit.tag !== undefined && (edit.tag || null) !== e.tag);
    const done = d.db.tx(() => {
      const r = d.db.money.update(id, {
        status: 'accepted', category, tag, space: d.db.money.category(category)?.space ?? e.space, decidedAt: new Date(now()).toISOString(),
        ...(amount !== null && { amountCents: amount, amountEurCents: e.fx ? e.amountEurCents : amount }), ...(edit.date && { date: edit.date }),
      })!;
      const key = normalizeMerchant(e.merchant);
      if (key && category !== 'other' && (mine || !d.db.money.rule(key))) d.db.money.setRule(key, category, tag, mine ? 'me' : e.createdBy === 'me' ? 'me' : 'bob');
      return r;
    });
    if (src !== null) logEntry(done, src ?? (done.createdBy === 'acc' ? 'bob' : 'me'));
    alerts(done);
    changed(done);
    return done;
  }

  function entryFrom(text: string): NewMoneyEntry | null {
    const p = parseMoneyLine(text, [...MONEY_TAGS, ...categories().map((c) => c.id)]);
    if (!p) return null;
    const c = categorize(p.text, p.text, p.hashtags);
    return { date: today(), amountCents: p.amountCents, amountEurCents: p.amountCents, direction: c.category === 'income' ? 'in' : 'out', merchant: p.text.slice(0, 120), category: c.category, tag: c.tag, space: c.space, source: 'manual', status: 'draft', createdBy: 'me' };
  }

  return {
    settings,
    categorize,
    week,
    accept,

    setSettings(patch: unknown) {
      const next = { ...settings(), ...z.strictObject({ weekStart: z.number().int().min(1).max(7), ownNames: z.array(z.string().trim().max(80)).max(10) }).partial().parse(patch) };
      d.db.settings.set('money', JSON.stringify(next));
      changed();
      return next;
    },
    categories,
    putCategories(list: unknown) {
      const Cat = z.strictObject({
        id: z.string().regex(/^[a-z][a-z0-9_]{0,30}$/), label: z.string().trim().min(1).max(60), space: z.enum(['weekly', 'bills', 'gifts', 'buffer', 'income', 'savings']),
        weeklyLimitCents: z.number().int().min(0).max(10_000_00).nullable(), monthlyCapCents: z.number().int().min(0).max(100_000_00).nullable(), keywords: z.array(z.string().trim().min(1).max(40)).max(80), sort: z.number().int(),
      });
      const cats = z.array(Cat).max(40).parse(list);
      d.db.tx(() => cats.forEach((c) => d.db.money.putCategory(c as MoneyCategory)));
      changed();
      return categories();
    },

    /** Быстрый ввод: это трата? Превью для чипов «€4.50 · Restaurants · friends». */
    preview(text: string) {
      const e = entryFrom(text);
      return e && { amountCents: e.amountCents, merchant: e.merchant, category: e.category, categoryLabel: label(e.category), tag: e.tag, chip: `${formatEur(e.amountCents)} · ${label(e.category)}${e.tag ? ` · ${e.tag}` : ''}` };
    },
    /** Мой ввод — сразу в учёте (src:me). */
    quick(text: string): MoneyEntry | null {
      const e = entryFrom(text);
      return e ? accept(d.db.money.add(e).id, {}, 'me') : null;
    },
    manual(body: unknown): MoneyEntry {
      const b = z.strictObject({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), amount: z.union([z.number(), z.string()]), merchant: z.string().trim().max(120).default(''), category: z.string(), tag: z.string().nullable().optional(), note: z.string().max(500).optional() }).parse(body);
      const amount = cents(b.amount);
      const cat = d.db.money.category(b.category);
      if (amount === null || !cat) throw fail(amount === null ? 'cannot read the amount' : `unknown category ${b.category}`);
      const e = d.db.money.add({ date: b.date, amountCents: amount, amountEurCents: amount, direction: cat.id === 'income' ? 'in' : 'out', merchant: b.merchant, category: cat.id, tag: b.tag ?? null, space: cat.space, source: 'manual', status: 'draft', createdBy: 'me', ...(b.note && { note: b.note }) });
      return accept(e.id, {}, 'me');
    },

    /** propose_money_entries: черновики с флагами; правило магазина важнее категории Acc. */
    propose(ctx: { agent: string }, body: unknown, docKind?: 'receipt' | 'invoice'): string {
      const a = TeamTools.propose_money_entries.parse(body);
      const t = today();
      const made: MoneyEntry[] = [];
      for (const x of a.entries) {
        const amount = cents(x.amount);
        if (amount === null) throw fail(`cannot read the amount "${x.amount}" (${x.merchant})`);
        const fx = !!x.currency && x.currency !== 'EUR';
        const eur = fx ? cents(x.amountEur) : amount;
        if (fx && eur === null) throw fail(`${x.merchant}: amountEur is required for ${x.currency}`);
        const flags: string[] = [];
        if (amount <= 0 || Math.abs(eur!) > MAX_ENTRY) flags.push('check');
        if (x.date > t || x.date < addDays(t, -365)) flags.push('date');
        const rule = d.db.money.rule(normalizeMerchant(x.merchant));
        let category = rule?.category ?? x.category;
        if (!d.db.money.category(category)) (flags.push('category'), (category = 'other'));
        const tag = x.tag && (MONEY_TAGS as readonly string[]).includes(x.tag) ? x.tag : (rule?.tag ?? null);
        if (x.items?.length) {
          const sum = x.items.reduce((n, i) => n + (cents(i.amount) ?? 0), 0);
          const total = cents(x.receiptTotal) ?? amount;
          if (Math.abs(sum - total) > 5 && x.items.length > 0 && a.entries.length === 1) flags.push('items');
        }
        const dup = d.db.money.matchReceipt(eur!, addDays(x.date, -2), addDays(x.date, 2));
        if (dup) flags.push('duplicate');
        made.push(
          d.db.money.add({
            date: x.date, amountCents: amount, amountEurCents: eur!, currency: x.currency ?? 'EUR', fx, direction: category === 'income' ? 'in' : 'out', merchant: x.merchant, category, tag,
            space: d.db.money.category(category)!.space, payment: x.payment ?? 'unknown', source: docKind ?? 'bob', documentId: a.documentId ?? null, note: x.note ?? null, flags, status: 'draft', createdBy: ctx.agent,
          }),
        );
      }
      changed();
      void d.notify({ title: 'Acc: spending to review', body: made.map((e) => `${label(e.category)} · ${e.merchant} · ${formatEur(e.amountEurCents)}`).join('\n').slice(0, 180), url: '/#/money', tag: 'money-drafts', kind: 'approval' });
      const fl = made.filter((e) => e.flags.length);
      return `${made.length} draft entr${made.length === 1 ? 'y' : 'ies'} saved: ${made.map((e) => `${e.id} ${e.category} ${logEur(e.amountEurCents)}`).join('; ')}.${fl.length ? ` Flags: ${fl.map((e) => `${e.id} ${e.flags.join('/')}`).join('; ')} — mention them to the owner.` : ''} The owner accepts or edits them in the app; do not log them yourself.`;
    },
    reject(id: string) {
      const e = d.db.money.get(id);
      if (!e || e.status !== 'draft') throw fail(e ? `already ${e.status}` : 'entry not found', e ? 409 : 404);
      const r = d.db.money.update(id, { status: 'rejected', decidedAt: new Date(now()).toISOString() })!;
      changed(r);
      return r;
    },
    /** Правка принятой записи (Entries): смена категории учит правило. */
    patch(id: string, body: unknown) {
      const p = z.strictObject({ category: z.string().optional(), tag: z.string().nullable().optional(), amount: z.union([z.number(), z.string()]).optional(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), merchant: z.string().trim().max(120).optional() }).parse(body);
      const e = d.db.money.get(id);
      if (!e) throw fail('entry not found', 404);
      if (e.status === 'draft') return accept(id, p);
      const cat = p.category ? d.db.money.category(p.category) : null;
      if (p.category && !cat) throw fail(`unknown category ${p.category}`);
      const amount = p.amount !== undefined ? cents(p.amount) : null;
      const r = d.db.money.update(id, { ...(cat && { category: cat.id, space: cat.space }), ...(p.tag !== undefined && { tag: p.tag }), ...(amount !== null && { amountCents: amount, amountEurCents: amount }), ...(p.date && { date: p.date }), ...(p.merchant !== undefined && { merchant: p.merchant }) })!;
      if (cat && normalizeMerchant(r.merchant)) d.db.money.setRule(normalizeMerchant(r.merchant), cat.id, r.tag, 'me');
      changed(r);
      return r;
    },
    remove(id: string) {
      if (!d.db.money.remove(id)) throw fail('entry not found', 404);
      changed();
      return { ok: true };
    },
    list: (q: Parameters<Db['money']['list']>[0]) => d.db.money.list(q),

    /** Statement (N26 CSV, or an N26 / Wise / Monobank PDF) → drafts of one import. Own transfers are savings, a row
     *  matching a receipt is linked, a row seen before is skipped. UAH goes to EUR at the NBU rate of its day. */
    async importStatement(st: Statement, name: string) {
      const need = st.rows.filter((r) => r.eurCents === null).map((r) => r.date).sort();
      return this.addImport(st, name, need.length ? await (d.fx ?? nbuRates)('UAH', need[0]!, need.at(-1)!) : new Map());
    },
    addImport(st: Statement, name: string, rates: Map<string, number>) {
      const rateOn = (date: string) => {
        const k = [...rates.keys()].filter((x) => x <= date).sort().at(-1);
        if (!k) throw fail(`No NBU rate for ${date}: try again later`, 502);
        return rates.get(k)!;
      };
      const importId = `imp_${now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      let skipped = 0;
      const own = settings().ownNames;
      const made = d.db.tx(() =>
        st.rows.flatMap((r) => {
          if (d.db.money.hasCsvRow(r.hash)) return (skipped++, []);
          const eur = r.eurCents ?? Math.round(r.origCents / rateOn(r.date));
          const spend = -eur; // in a statement money out is < 0
          if (!spend) return [];
          // a rule decides "own transfer or not" when there is one (a top-up from mum taught as income stays income);
          // without a rule the bank's own mark and my names decide
          const rule = d.db.money.rule(normalizeMerchant(r.payee));
          const mine = rule ? rule.category === 'savings' : r.own === true || ownTransfer(r, own);
          let c: { category: string; tag: string | null; space: string; by?: string } = mine ? { category: 'savings', tag: null, space: 'savings' } : spend < 0 ? { category: 'income', tag: null, space: 'income' } : categorize(r.payee, r.reference);
          // money out never lands in Income (a friend who paid me back and whom I pay later): the bank's hint, else Other
          if (!mine && spend > 0 && (c.by === 'unknown' || c.space === 'income')) {
            const h = r.hint ? d.db.money.category(r.hint) : null;
            c = h ? { category: h.id, tag: null, space: h.space } : { category: 'other', tag: null, space: d.db.money.category('other')?.space ?? 'weekly' };
          }
          const match = !mine && spend > 0 ? d.db.money.matchReceipt(spend, addDays(r.date, -2), addDays(r.date, 2)) : null;
          const fx = r.origCurrency !== 'EUR';
          return [
            d.db.money.add({
              date: r.date, amountCents: fx ? -r.origCents : spend, amountEurCents: spend, currency: r.origCurrency, fx, direction: spend < 0 ? 'in' : 'out',
              merchant: r.payee.slice(0, 120), category: c.category, tag: c.tag, space: c.space, account: st.bank,
              payment: /mastercard|card|karte|MCC/i.test(r.type) ? 'card' : /transfer|überweisung|lastschrift|belastung|sent money|received money|direct debit/i.test(r.type) ? 'transfer' : 'unknown',
              source: 'csv', csvRowHash: r.hash, importId, note: [r.type, r.reference].filter(Boolean).join(' · ').slice(0, 300) || null, flags: match ? ['matched'] : mine ? ['own'] : [],
              status: 'draft', createdBy: 'acc', linkedEntryId: match?.id ?? null,
            }),
          ];
        }),
      );
      d.db.settings.set(`money.import.${importId}`, name.slice(0, 80));
      changed();
      return { importId, name, bank: st.bank, mismatches: st.mismatches, skipped, rows: made };
    },
    importCsv(text: string, name: string) {
      return this.addImport({ bank: 'n26', mismatches: 0, rows: parseN26(text).map(fromCsv) }, name, new Map());
    },
    /** Принять строки импорта одной операцией: одна строка в Money Log на импорт. */
    commit(importId: string, body: unknown) {
      const b = z.strictObject({ rows: z.array(z.strictObject({ id: z.string(), accept: z.boolean(), category: z.string().optional(), tag: z.string().nullable().optional() })).max(2_000) }).parse(body);
      const drafts = new Map(d.db.money.list({ importId, status: 'draft' }).map((e) => [e.id, e]));
      let n = 0, sum = 0;
      for (const r of b.rows) {
        const e = drafts.get(r.id);
        if (!e) continue;
        if (!r.accept) d.db.money.update(e.id, { status: 'rejected', decidedAt: new Date(now()).toISOString() });
        else if (e.linkedEntryId) {
          // та же трата уже есть чеком — строка выписки только связывается
          d.db.money.update(e.id, { status: 'linked', decidedAt: new Date(now()).toISOString() });
          d.db.money.update(e.linkedEntryId, { linkedEntryId: e.id });
        } else {
          const done = accept(e.id, { ...(r.category && { category: r.category }), ...(r.tag !== undefined && { tag: r.tag }) }, null);
          n++;
          if (done.direction === 'out' && done.space !== 'savings') sum += done.amountEurCents;
        }
      }
      if (n) log('import', `${n} rows, ${logEur(sum)} — ${d.db.settings.get(`money.import.${importId}`) ?? importId}`, 'bob');
      changed();
      return { accepted: n, spent: sum };
    },

    /** Факты месяца для черновика Finance Review и экрана. */
    month(ym: string) {
      const { from, to } = span(ym);
      const rows = d.db.money.list({ from, to, status: 'accepted' });
      const out = rows.filter((e) => e.direction === 'out' && e.space !== 'savings');
      const sumBy = (key: (e: MoneyEntry) => string | null) => {
        const map = new Map<string, number>();
        for (const e of out) {
          const k = key(e);
          if (k) map.set(k, (map.get(k) ?? 0) + e.amountEurCents);
        }
        return Object.fromEntries([...map].sort((a, b) => b[1] - a[1]));
      };
      const cats = categories();
      // недели месяца с перерасходом: по категориям с лимитом
      const overruns: { week: string; category: string; spent: number; limit: number }[] = [];
      for (let w = weekOf(from, settings().weekStart).from; w <= to; w = addDays(w, 7)) {
        const v = week(w);
        for (const c of v.categories) if (c.limit && c.spent > c.limit) overruns.push({ week: w, category: c.label, spent: c.spent, limit: c.limit });
      }
      const byCategory = sumBy((e) => e.category);
      const caps = cats.filter((c) => c.monthlyCapCents !== null).map((c) => ({ category: c.label, spent: byCategory[c.id] ?? 0, cap: c.monthlyCapCents!, over: (byCategory[c.id] ?? 0) > c.monthlyCapCents! }));
      // the 3 months before, for "what changed"; 12 months for the trend
      const prev = [1, 2, 3].map((n) => totals(shiftYm(ym, -n)));
      const avg3 = { spent: Math.round(prev.reduce((n, p) => n + p.spent, 0) / 3), byCategory: {} as Record<string, number> };
      for (const id of new Set(prev.flatMap((p) => Object.keys(p.byCategory)))) avg3.byCategory[id] = Math.round(prev.reduce((n, p) => n + (p.byCategory[id] ?? 0), 0) / 3);
      const closedAt = d.db.settings.get(`money.closed.${ym}`);
      const accounts: Record<string, number> = {};
      for (const e of d.db.money.list({ from, to })) if (e.account && e.status !== 'rejected') accounts[e.account] = (accounts[e.account] ?? 0) + 1;
      return {
        ym, from, to, entries: rows.length,
        spent: out.reduce((n, e) => n + e.amountEurCents, 0),
        income: -rows.filter((e) => e.direction === 'in' && e.space !== 'savings').reduce((n, e) => n + e.amountEurCents, 0),
        byCategory, bySpace: sumBy((e) => e.space), byTag: sumBy((e) => e.tag), overruns, caps,
        byAccount: sumBy((e) => e.account), byMerchant: Object.fromEntries(Object.entries(sumBy((e) => e.merchant || null)).slice(0, 8)),
        avg3,
        history: Array.from({ length: 12 }, (_, i) => shiftYm(ym, i - 11)).map((m) => {
          const t = totals(m);
          return { ym: m, spent: t.spent, income: t.income, byAccount: t.byAccount, byCategory: t.byCategory };
        }),
        accounts, coverage: d.db.money.coverage(), drafts: d.db.money.list({ from, to, status: 'draft' }).length,
        closedAt, changedSinceClose: closedAt ? rows.filter((e) => (e.decidedAt ?? e.createdAt) > closedAt).length : 0,
      };
    },
    /** Close the month: nothing left to check, then Bob writes the review. Changes after that are counted, not blocked. */
    close(ym: string) {
      const drafts = d.db.money.list({ ...span(ym), status: 'draft' }).length;
      if (drafts) throw fail(`${drafts} entries of ${ym} still wait for a check`, 409);
      d.db.settings.set(`money.closed.${ym}`, new Date(now()).toISOString());
      changed();
    },
    exportCsv(ym: string): string {
      const rows = d.db.money.list({ from: `${ym}-01`, to: `${ym}-31`, status: 'accepted' }).reverse();
      const q = (s: string) => (/[",;\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
      return ['date,amount,category,tag,merchant', ...rows.map((e) => [e.date, (e.amountEurCents / 100).toFixed(2), e.category, e.tag ?? '', q(e.merchant)].join(','))].join('\n') + '\n';
    },

    /** money_summary: итоги, без записей. */
    summary(date = today()): string {
      const w = week(date);
      const m = this.month(date.slice(0, 7));
      const line = (c: WeekView['categories'][number]) => `${c.label} ${logEur(c.spent)}${c.limit ? ` / ${logEur(c.limit)}` : ''}`;
      return [`Week ${w.from}…${w.to}: ${logEur(w.spent)}${w.limit ? ` / ${logEur(w.limit)}` : ''}, ${w.daysLeft} days left.`, ...w.categories.map((c) => `- ${line(c)}`), `Month ${m.ym}: spent ${logEur(m.spent)}${m.income ? `, income ${logEur(m.income)}` : ''}.`, ...Object.entries(m.byCategory).map(([k, v]) => `- ${label(k)} ${logEur(v)}`)].join('\n');
    },

    /** Бриф: строку рендерит код; модели — только «on track / N over». */
    brief(date: string): { line: string; digest: string } | null {
      const w = week(date);
      if (!w.limit && !w.spent) return null;
      const over = w.categories.filter((c) => c.limit && c.spent > c.limit);
      const top = w.categories.filter((c) => c.limit).sort((a, b) => b.spent / b.limit! - a.spent / a.limit!)[0];
      return {
        line: `This week: ${formatEur(w.spent)}${w.limit ? ` / ${formatEur(w.limit)}` : ''}${top ? ` · ${top.label} ${formatEur(top.spent)} / ${formatEur(top.limit!)}` : ''}`,
        digest: `Money: ${over.length ? `${over.length} categor${over.length === 1 ? 'y' : 'ies'} over the weekly limit` : 'on track'}.`,
      };
    },
    drafts: () => d.db.money.list({ status: 'draft' }),
  };
}
export type MoneyService = ReturnType<typeof moneyService>;

export function moneyRoutes(app: FastifyInstance, s: MoneyService, o: { monthDraft: (ym: string) => Promise<{ taskId: string }> }) {
  const Ym = z.object({ ym: z.string().regex(/^\d{4}-\d{2}$/) });
  app.get('/money/week', async (req) => s.week(z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).parse(req.query).date));
  app.get('/money/entries', async (req) => s.list(z.object({ from: z.string().optional(), to: z.string().optional(), category: z.string().optional(), tag: z.string().optional(), status: z.string().optional(), importId: z.string().optional() }).parse(req.query)));
  app.post('/money/entries', async (req, reply) => reply.code(201).send(s.manual(req.body)));
  app.post('/money/parse', async (req) => ({ money: s.preview(z.object({ text: z.string().max(500) }).parse(req.body).text) }));
  app.post('/money/quick', async (req, reply) => {
    const e = s.quick(z.object({ text: z.string().max(500) }).parse(req.body).text);
    return e ? reply.code(201).send(e) : reply.code(400).send({ error: 'No amount found' });
  });
  app.patch('/money/entries/:id', async (req) => s.patch(z.object({ id: z.string() }).parse(req.params).id, req.body));
  app.post('/money/entries/:id/accept', async (req) => s.accept(z.object({ id: z.string() }).parse(req.params).id, z.object({ category: z.string().optional(), tag: z.string().nullable().optional(), amount: z.union([z.number(), z.string()]).optional(), date: z.string().optional() }).parse(req.body ?? {})));
  app.post('/money/entries/:id/reject', async (req) => s.reject(z.object({ id: z.string() }).parse(req.params).id));
  app.delete('/money/entries/:id', async (req) => s.remove(z.object({ id: z.string() }).parse(req.params).id));
  app.post('/money/import', { bodyLimit: 5 * 1024 * 1024 }, async (req) => {
    const b = z.object({ name: z.string().max(200).default('N26'), text: z.string().max(2 * 1024 * 1024 + 1).optional(), pdf: z.string().max(4_300_000).optional() }).parse(req.body);
    if (b.pdf) return s.importStatement(parseStatement(await pdfText(Buffer.from(b.pdf, 'base64'))), b.name);
    if (b.text !== undefined) return s.importCsv(b.text, b.name);
    throw Object.assign(new Error('send text (CSV) or pdf (base64)'), { statusCode: 400 });
  });
  app.post('/money/import/:id/commit', async (req) => s.commit(z.object({ id: z.string() }).parse(req.params).id, req.body));
  app.get('/money/settings', async () => ({ ...s.settings(), categories: s.categories() }));
  app.put('/money/settings', async (req) => {
    const b = z.object({ weekStart: z.number().optional(), ownNames: z.array(z.string()).optional(), categories: z.array(z.unknown()).optional() }).parse(req.body);
    const { categories, ...rest } = b;
    if (categories) s.putCategories(categories);
    return { ...s.setSettings(rest), categories: s.categories() };
  });
  app.get('/money/month', async (req) => s.month(Ym.parse(req.query).ym));
  app.post('/money/month/draft', async (req, reply) => reply.code(202).send(await o.monthDraft(Ym.parse(req.body).ym)));
  app.post('/money/month/close', async (req, reply) => {
    const { ym } = Ym.parse(req.body);
    s.close(ym);
    return reply.code(202).send(await o.monthDraft(ym));
  });
  app.get('/money/export.csv', async (req, reply) => {
    const { ym } = Ym.parse(req.query);
    return reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="kityz-${ym}.csv"`).send(s.exportCsv(ym));
  });
}
