// Интеграции — подключаемые модули Home (погода, дальше Gmail, Spotify). Каждая — модуль в коде этого репозитория
// по одному образцу (Integration ниже): включается и выключается в System → Integrations. Чужой код со стороны не
// загружается: модуль работает с правами сервера, а это токены и vault.
// Ключи (пароль приложения, API-ключ) хранятся зашифрованными (SECRETS_KEY) и наружу не уходят никогда — только «есть ключ».
// Данные виджета — с кэшем и таймаутом: медленный внешний сервис не держит Home.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parseWeather, weatherWord, type Location, type OpenMeteo } from './brief/collect.ts';
import { decrypt, encrypt } from './secrets.ts';

export interface IntegrationCtx {
  /** Ключ этой интеграции, расшифрованный только в памяти; null — не задан. */
  key: () => string | null;
  tz: string;
  fetch: typeof fetch;
  now: () => number;
}

export interface Integration {
  id: string;
  name: string;
  /** Одна строка: что она даёт. */
  description: string;
  /** none — работает сразу; key — нужен ключ (пароль приложения, API-ключ). */
  auth: 'none' | 'key';
  /** Подпись поля ключа, например «App password». */
  keyLabel?: string;
  defaultOn: boolean;
  /** Чего не хватает, одной строкой (null — всё готово): «Set your city in Brief». */
  missing: (ctx: IntegrationCtx) => string | null;
  /** Данные виджета Home и сколько их держать в кэше. */
  widget: { ttlMs: number; load: (ctx: IntegrationCtx) => Promise<unknown> };
}

// ---------------- погода (Open-Meteo, без ключа; город — из настроек брифа) ----------------

export interface WeatherWidget {
  place: string;
  now: { temp: number; feels: number; word: string };
  today: ReturnType<typeof parseWeather>['today'];
  tomorrow: ReturnType<typeof parseWeather>['tomorrow'];
  /** Следующие 8 часов. */
  hours: { time: string; temp: number; rain: number; word: string }[];
}
type OpenMeteoNow = OpenMeteo & {
  current: { time: string; temperature_2m: number; apparent_temperature: number; weather_code: number };
  hourly: OpenMeteo['hourly'] & { temperature_2m: number[]; weather_code: number[] };
};

export const weatherNowUrl = (l: Location, tz: string) =>
  `https://api.open-meteo.com/v1/forecast?latitude=${l.lat.toFixed(2)}&longitude=${l.lon.toFixed(2)}&timezone=${encodeURIComponent(tz)}&forecast_days=2` +
  '&current=temperature_2m,apparent_temperature,weather_code' +
  '&daily=weather_code,temperature_2m_max,temperature_2m_min,apparent_temperature_max,apparent_temperature_min,sunrise,sunset' +
  '&hourly=precipitation_probability,wind_speed_10m,temperature_2m,weather_code';

export function parseWeatherNow(j: OpenMeteoNow, place: string): WeatherWidget {
  const day = parseWeather(j, j.current.time.slice(0, 10), place);
  const from = j.hourly.time.findIndex((t) => t > j.current.time);
  const hours = (from < 0 ? [] : j.hourly.time.slice(from, from + 8)).map((t, k) => ({
    time: t.slice(11, 16),
    temp: Math.round(j.hourly.temperature_2m[from + k]!),
    rain: j.hourly.precipitation_probability[from + k] ?? 0,
    word: weatherWord(j.hourly.weather_code[from + k]!),
  }));
  return { place, now: { temp: Math.round(j.current.temperature_2m), feels: Math.round(j.current.apparent_temperature), word: weatherWord(j.current.weather_code) }, today: day.today, tomorrow: day.tomorrow, hours };
}

export function weatherIntegration(location: () => Location | null): Integration {
  return {
    id: 'weather',
    name: 'Weather',
    description: 'Now, the next hours and tomorrow for your city (Open-Meteo, no account).',
    auth: 'none',
    defaultOn: true,
    missing: () => (location() ? null : 'Set your city in Brief → Weather'),
    widget: {
      ttlMs: 15 * 60_000,
      async load(ctx) {
        const l = location()!;
        const r = await ctx.fetch(weatherNowUrl(l, ctx.tz), { signal: AbortSignal.timeout(8_000) });
        if (!r.ok) throw new Error(`Open-Meteo answered ${r.status}`);
        return parseWeatherNow((await r.json()) as OpenMeteoNow, l.name);
      },
    },
  };
}

// ---------------- реестр ----------------

export interface IntegrationsDeps {
  list: Integration[];
  settings: { get(key: string): string | null; set(key: string, value: string): void };
  secretsKey: Buffer | null;
  tz: () => string;
  fetch?: typeof fetch;
  now?: () => number;
}

const fail = (message: string, statusCode: number) => Object.assign(new Error(message), { statusCode });

export function integrationsService(d: IntegrationsDeps) {
  const now = d.now ?? Date.now;
  const cache = new Map<string, { at: number; data: unknown }>();
  const find = (id: string) => d.list.find((i) => i.id === id) ?? null;
  const enabled = (i: Integration) => (d.settings.get(`integration.${i.id}.on`) ?? (i.defaultOn ? '1' : '0')) === '1';
  const keyOf = (i: Integration) => {
    const enc = d.settings.get(`integration.${i.id}.key`);
    return enc ? decrypt(d.secretsKey, enc) : null;
  };
  const ctx = (i: Integration): IntegrationCtx => ({ key: () => keyOf(i), tz: d.tz(), fetch: d.fetch ?? fetch, now });
  const missing = (i: Integration) => (i.auth === 'key' && !d.settings.get(`integration.${i.id}.key`) ? `Add the ${i.keyLabel ?? 'key'}` : i.missing(ctx(i)));

  const view = (i: Integration) => ({
    id: i.id,
    name: i.name,
    description: i.description,
    auth: i.auth,
    keyLabel: i.keyLabel ?? null,
    enabled: enabled(i),
    // только факт, сам ключ не уходит никогда
    hasKey: !!d.settings.get(`integration.${i.id}.key`),
    missing: missing(i),
  });

  return {
    list: () => d.list.map(view),
    /** Включить или выключить; key — сохранить (зашифрованным), null — удалить. */
    update(id: string, p: { enabled?: boolean | undefined; key?: string | null | undefined }) {
      const i = find(id);
      if (!i) throw fail('integration not found', 404);
      if (p.enabled !== undefined) d.settings.set(`integration.${i.id}.on`, p.enabled ? '1' : '0');
      if (p.key !== undefined) {
        if (i.auth !== 'key') throw fail(`${i.name} does not use a key`, 400);
        d.settings.set(`integration.${i.id}.key`, p.key ? encrypt(d.secretsKey, p.key) : '');
      }
      cache.delete(i.id);
      return view(i);
    },
    /** Данные виджета: { ok, data } или { ok: false, missing | error } — Home показывает, что не так, и не падает. */
    async widget(id: string): Promise<{ ok: true; data: unknown; at: string } | { ok: false; missing?: string; error?: string }> {
      const i = find(id);
      if (!i) throw fail('integration not found', 404);
      if (!enabled(i)) return { ok: false, missing: `Turn on ${i.name} in System → Integrations` };
      const m = missing(i);
      if (m) return { ok: false, missing: m };
      const hit = cache.get(i.id);
      if (hit && now() - hit.at < i.widget.ttlMs) return { ok: true, data: hit.data, at: new Date(hit.at).toISOString() };
      try {
        const data = await i.widget.load(ctx(i));
        cache.set(i.id, { at: now(), data });
        return { ok: true, data, at: new Date(now()).toISOString() };
      } catch (e) {
        // старые данные лучше пустого виджета, если сервис ненадолго лёг
        if (hit) return { ok: true, data: hit.data, at: new Date(hit.at).toISOString() };
        return { ok: false, error: (e as Error).message.slice(0, 200) };
      }
    },
  };
}
export type IntegrationsService = ReturnType<typeof integrationsService>;

/** Раскладка Home: порядок виджетов и какие включены; общая для телефона и компьютера. */
const Layout = z.array(z.strictObject({ id: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/), on: z.boolean() })).max(60);

export function integrationRoutes(app: FastifyInstance, s: IntegrationsService, settings: IntegrationsDeps['settings']) {
  app.get('/integrations', async () => s.list());
  app.patch('/integrations/:id', async (req) => {
    const { id } = z.object({ id: z.string().max(40) }).parse(req.params);
    return s.update(id, z.strictObject({ enabled: z.boolean().optional(), key: z.string().trim().min(1).max(500).nullable().optional() }).parse(req.body));
  });
  app.get('/integrations/:id/widget', async (req) => s.widget(z.object({ id: z.string().max(40) }).parse(req.params).id));
  app.get('/home-layout', async () => {
    const raw = settings.get('home.layout');
    return raw ? (JSON.parse(raw) as unknown) : null;
  });
  app.put('/home-layout', async (req) => {
    const layout = Layout.parse(req.body);
    settings.set('home.layout', JSON.stringify(layout));
    return layout;
  });
}
