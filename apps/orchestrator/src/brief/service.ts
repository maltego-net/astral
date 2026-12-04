// Бриф (5.5): расписание (07:30 будни / 09:00 выходные в USER_TZ, недельный обзор в вс 18:00), генерация, вступление
// (Life или шаблон — модель никогда не задерживает пуш), доставка пушем, секция в Journal между маркерами, REST.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { addDays, isoWeek, dateParts, toInstant, toLocal } from '@kityz/core';
import type { BriefKind, BriefRow, Db } from '../db.ts';
import type { PushMessage } from '../push.ts';
import type { NotesService } from '../vault/notes.ts';
import type { VaultStore } from '../vault/store.ts';
import type { Collector, Location } from './collect.ts';
import { MARKERS, cardMarkdown, checkIntro, digestForModel, introPrompt, journalSection, pushBody, pushTitle, templateIntro, upsertSection, weeklySection, weeklyTemplateIntro, type BriefData, type BriefLang, type WeeklyData } from './text.ts';

export interface BriefSettings {
  weekday: string;
  weekend: string;
  lang: BriefLang;
  location: Location | null;
  templateOnly: boolean;
  /** Отпуск: брифов нет по эту дату включительно. */
  pauseUntil: string | null;
  weeklyTime: string;
}
const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const SettingsPatch = z.strictObject({
  weekday: HHMM,
  weekend: HHMM,
  lang: z.enum(['en', 'ru', 'de']),
  location: z.strictObject({ name: z.string().min(1).max(80), lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) }),
  templateOnly: z.boolean(),
  pauseUntil: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  weeklyTime: HHMM,
}).partial();
export const DEFAULTS: BriefSettings = { weekday: '07:30', weekend: '09:00', lang: 'en', location: null, templateOnly: false, pauseUntil: null, weeklyTime: '18:00' };

const LATE_MS = 3 * 3_600_000;
const LEAD_MS = 5 * 60_000;
const isWeekend = (date: string) => [0, 6].includes(new Date(`${date}T12:00:00Z`).getUTCDay());
export const weekKey = (date: string) => {
  const w = isoWeek(dateParts(date));
  return `${w.year}-W${String(w.week).padStart(2, '0')}`;
};

/**
 * Что делать с утренним брифом сейчас: generate — начать (за 5 мин до времени); push — отправить (late — опоздал
 * после простоя); после 3 ч опоздания — только сгенерировать для приложения. Время — в USER_TZ (переход на зимнее
 * время бриф не сдвигает).
 */
export function morningPlan(now: number, s: BriefSettings, tz: string, row: { pushedAt: string | null } | null): { date: string; at: number; generate: boolean; push: false | 'ontime' | 'late' } {
  const date = toLocal(now, tz).date;
  const at = toInstant({ date, time: isWeekend(date) ? s.weekend : s.weekday }, tz);
  const none = { date, at, generate: false, push: false as const };
  if (s.pauseUntil && date <= s.pauseUntil) return none;
  if (now < at - LEAD_MS) return none;
  const push = now >= at && now - at <= LATE_MS && !row?.pushedAt ? (now - at > LEAD_MS ? 'late' : 'ontime') : false;
  return { date, at, generate: !row, push };
}

/** Недельный обзор: воскресенье после времени обзора (до 3 ч — с пушем). */
export function weeklyPlan(now: number, s: BriefSettings, tz: string, row: { pushedAt: string | null } | null): { date: string; generate: boolean; push: boolean } {
  const date = toLocal(now, tz).date;
  const no = { date, generate: false, push: false };
  if (new Date(`${date}T12:00:00Z`).getUTCDay() !== 0 || (s.pauseUntil && date <= s.pauseUntil)) return no;
  const at = toInstant({ date, time: s.weeklyTime }, tz);
  if (now < at) return no;
  return { date, generate: !row, push: !row?.pushedAt && now - at <= LATE_MS };
}

export interface BriefDeps {
  db: Db;
  tz: () => string;
  now?: () => number;
  collect: Collector;
  notes: NotesService | null;
  store: VaultStore | null;
  push: (m: PushMessage) => Promise<number>;
  /** Короткое вступление от Life: промпт → текст или null; должно уложиться в deadline (мс, момент). */
  runIntro: (prompt: string, deadline: number) => Promise<string | null>;
  /** Оба движка исчерпаны / Life нет / очередь на паузе — модель не пробуем. */
  modelUnavailable: () => boolean;
  broadcast: (type: string, data: unknown) => void;
  log?: { warn: (o: object, m: string) => void };
}

export function briefService(d: BriefDeps) {
  const now = () => (d.now ?? Date.now)();
  const inflight = new Map<string, Promise<BriefRow>>();

  function settings(): BriefSettings {
    const raw = d.db.settings.get('brief');
    if (!raw) return DEFAULTS;
    try {
      return { ...DEFAULTS, ...SettingsPatch.parse(JSON.parse(raw)) } as BriefSettings;
    } catch {
      return DEFAULTS;
    }
  }

  async function intro(data: BriefData, mode: 'auto' | 'model' | 'template', deadline: number): Promise<{ text: string; source: 'model' | 'template' }> {
    const s = settings();
    const fallback = data.kind === 'weekly' ? weeklyTemplateIntro(data, s.lang) : templateIntro(data, s.lang);
    if (mode === 'template' || (mode === 'auto' && s.templateOnly) || d.modelUnavailable()) return { text: fallback, source: 'template' };
    try {
      const prompt = `${introPrompt(s.lang, data.kind)}\n\n<data>\n${digestForModel(data)}\n</data>`;
      // модель никогда не задерживает: кто первый — ответ или срок
      const answer = await Promise.race([d.runIntro(prompt, deadline), new Promise<null>((r) => setTimeout(() => r(null), Math.max(0, deadline - now())).unref())]);
      const ok = checkIntro(answer);
      return ok ? { text: ok, source: 'model' } : { text: fallback, source: 'template' };
    } catch {
      return { text: fallback, source: 'template' };
    }
  }

  /** Секция в Journal: только между маркерами, ifHash, один повтор при конфликте. */
  function writeJournal(data: BriefData, body: string): string {
    if (!d.notes || !d.store) return 'skipped:no-vault';
    const store = d.store;
    const notes = d.notes;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        let path: string;
        if (data.kind === 'morning') path = notes.dailyNote(data.date, 'system').path;
        else {
          path = `${notes.config.daily.folder}/Weekly Reviews/${data.week} Review.md`;
          try {
            store.read(path);
          } catch (e) {
            if ((e as { statusCode?: number }).statusCode !== 404) throw e;
            let text = '';
            try {
              text = notes.renderTemplate(`${notes.config.templates}/Weekly Review.md`, `${data.week} Review`, { ...dateParts(data.date), hour: 18 });
            } catch {}
            store.create(path, text, 'system');
          }
        }
        const f = store.read(path);
        const next = data.kind === 'morning' ? upsertSection(f.content ?? '', MARKERS.brief, body, 'beforeH2') : upsertSection(f.content ?? '', MARKERS.weekly, body, 'afterH1');
        if (next !== f.content) {
          store.write(path, next, f.hash, 'system');
          store.agentLog(data.kind === 'morning' ? 'brief' : 'weekly review', `${data.kind === 'morning' ? `Morning brief ${data.date}` : `Week ${(data as WeeklyData).week}`} → ${path}`, 'brief');
        }
        return 'written';
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 409 && attempt === 0) continue;
        if (code === 409) return 'skipped:conflict';
        d.log?.warn({ err: e }, 'brief journal');
        return `skipped:${(e as Error).message.slice(0, 80)}`;
      }
    }
    return 'skipped:conflict';
  }

  async function generate(date: string, kind: BriefKind, mode: 'auto' | 'model' | 'template' = 'auto', deadline = now() + 60_000): Promise<BriefRow> {
    const key = `${date}|${kind}`;
    const running = inflight.get(key);
    if (running) return running;
    const p = (async () => {
      const data: BriefData = kind === 'morning' ? await d.collect.morning(date) : d.collect.weekly(date, weekKey(date));
      const i = await intro(data, mode, deadline);
      d.db.briefs.put({ date, kind, data, intro: i.text, introSource: i.source, textMd: cardMarkdown(data, i.text) });
      const journal = writeJournal(data, data.kind === 'morning' ? journalSection(data, i.text) : weeklySection(data));
      d.db.briefs.setJournal(date, kind, journal);
      const out = d.db.briefs.get(date, kind)!;
      d.broadcast('brief.updated', out);
      return out;
    })();
    inflight.set(key, p);
    try {
      return await p;
    } finally {
      inflight.delete(key);
    }
  }

  async function deliver(row: BriefRow, late: boolean) {
    const data = row.data as BriefData;
    await d.push({ title: pushTitle(data, late), body: pushBody(data), url: data.kind === 'weekly' ? `/#/brief/${row.date}/weekly` : `/#/brief/${row.date}`, tag: `brief-${row.kind}`, kind: 'brief' });
    d.db.briefs.setPushed(row.date, row.kind);
    d.broadcast('brief.updated', d.db.briefs.get(row.date, row.kind));
  }

  /** Раз в 30 с: генерация за 5 мин до времени, пуш в срок; после перезапуска — опоздание ≤ 3 ч с «(late)». */
  async function tick() {
    const s = settings();
    const tz = d.tz();
    const t = now();
    const m = morningPlan(t, s, tz, d.db.briefs.get(toLocal(t, tz).date, 'morning'));
    if (m.generate) await generate(m.date, 'morning', 'auto', m.push ? t + 60_000 : Math.min(m.at, t + 3 * 60_000));
    const again = morningPlan(now(), s, tz, d.db.briefs.get(m.date, 'morning'));
    const row = d.db.briefs.get(m.date, 'morning');
    if (row && again.push) await deliver(row, again.push === 'late');
    const w = weeklyPlan(t, s, tz, d.db.briefs.get(toLocal(t, tz).date, 'weekly'));
    if (w.generate) await generate(w.date, 'weekly', 'auto', t + 60_000);
    const wr = d.db.briefs.get(w.date, 'weekly');
    if (wr && weeklyPlan(now(), s, tz, wr).push) await deliver(wr, false);
  }

  return {
    tz: d.tz,
    settings,
    generate,
    deliver,
    tick,
    /** Дайджест для модели (инструмент Life get_brief): тот же урезанный текст, что для вступления. */
    async digest(date: string): Promise<string> {
      return digestForModel(await d.collect.morning(date));
    },
    start(): () => void {
      const run = () => void tick().catch((e: unknown) => d.log?.warn({ err: e }, 'brief tick'));
      run();
      const timer = setInterval(run, 30_000);
      timer.unref();
      return () => clearInterval(timer);
    },
    setSettings(patch: z.infer<typeof SettingsPatch>) {
      const next = { ...settings(), ...SettingsPatch.parse(patch) };
      d.db.settings.set('brief', JSON.stringify(next));
      d.broadcast('settings.updated', { brief: next });
      return next;
    },
  };
}
export type BriefService = ReturnType<typeof briefService>;

export function briefRoutes(app: FastifyInstance, s: BriefService, o: { db: Db; tz: () => string; now?: () => number; fetch?: typeof fetch }) {
  const Date_ = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
  const Kind = z.enum(['morning', 'weekly']);
  const today = () => toLocal((o.now ?? Date.now)(), o.tz()).date;
  app.get('/brief/settings', async () => s.settings());
  app.put('/brief/settings', async (req) => s.setSettings(SettingsPatch.parse(req.body)));
  // поиск города для координат погоды: Open-Meteo Geocoding, без ключа
  app.get('/brief/geocode', async (req) => {
    const q = z.object({ q: z.string().min(2).max(80) }).parse(req.query).q;
    const r = await (o.fetch ?? fetch)(`https://geocoding-api.open-meteo.com/v1/search?count=5&format=json&name=${encodeURIComponent(q)}`, { signal: AbortSignal.timeout(5_000) });
    if (!r.ok) throw Object.assign(new Error('City search is unavailable right now'), { statusCode: 502 });
    const j = (await r.json()) as { results?: { name: string; country?: string; latitude: number; longitude: number }[] };
    return (j.results ?? []).map((x) => ({ name: x.country ? `${x.name}, ${x.country}` : x.name, lat: Math.round(x.latitude * 100) / 100, lon: Math.round(x.longitude * 100) / 100 }));
  });
  /** История: последние N дней (по умолчанию 14). */
  app.get('/briefs', async (req) => {
    const days = z.object({ days: z.coerce.number().int().min(1).max(60).default(14) }).parse(req.query).days;
    const from = addDays(today(), -days);
    return o.db.briefs.list(120).filter((r) => r.date >= from);
  });
  app.get('/briefs/:date', async (req, reply) => {
    const p = z.object({ date: Date_ }).parse(req.params);
    const kind = z.object({ kind: Kind.default('morning') }).parse(req.query).kind;
    return o.db.briefs.get(p.date, kind) ?? reply.code(404).send({ error: 'No brief for this day yet' });
  });
  /** «Brief me now» и Regenerate: без пуша. */
  app.post('/briefs', async (req) => {
    const b = z.object({ date: Date_.optional(), kind: Kind.default('morning'), mode: z.enum(['auto', 'model', 'template']).default('auto') }).parse(req.body ?? {});
    return s.generate(b.date ?? today(), b.kind, b.mode);
  });
}
