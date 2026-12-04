// Интеграции Home: включение, ключ (зашифрован, наружу — только «есть»), кэш виджета, «чего не хватает», раскладка Home.
import { randomBytes } from 'node:crypto';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { openDb } from '../src/db.ts';
import { integrationRoutes, integrationsService, parseWeatherNow, type Integration } from '../src/integrations.ts';

const open: { close: () => Promise<unknown> }[] = [];
afterEach(async () => {
  while (open.length) await open.pop()!.close();
});

function setup(extra: Partial<Integration> = {}) {
  const db = openDb(':memory:');
  let t = 1_000_000;
  let loads = 0;
  let broken = false;
  const mail: Integration = {
    id: 'mail',
    name: 'Mail',
    description: 'test',
    auth: 'key',
    keyLabel: 'App password',
    defaultOn: false,
    missing: () => null,
    widget: {
      ttlMs: 60_000,
      load: async (ctx) => {
        loads++;
        if (broken) throw new Error('server down');
        return { unread: 3, keyLength: ctx.key()!.length };
      },
    },
    ...extra,
  };
  const s = integrationsService({ list: [mail], settings: db.settings, secretsKey: randomBytes(32), tz: () => 'Europe/Berlin', now: () => t });
  return { db, s, tick: (ms: number) => (t += ms), loads: () => loads, breakIt: () => (broken = true) };
}

describe('integrations', () => {
  it('выключена → просьба включить; без ключа → просьба добавить; ключ зашифрован и не уходит наружу', async () => {
    const { db, s } = setup();
    expect(await s.widget('mail')).toEqual({ ok: false, missing: 'Turn on Mail in System → Integrations' });
    s.update('mail', { enabled: true });
    expect(await s.widget('mail')).toEqual({ ok: false, missing: 'Add the App password' });
    const v = s.update('mail', { key: 'abcd efgh ijkl mnop' });
    expect(v).toMatchObject({ enabled: true, hasKey: true, missing: null });
    expect(JSON.stringify(v)).not.toContain('abcd');
    expect(db.settings.get('integration.mail.key')).not.toContain('abcd');
    expect(await s.widget('mail')).toMatchObject({ ok: true, data: { unread: 3, keyLength: 19 } });
    s.update('mail', { key: null });
    expect(s.list()[0]).toMatchObject({ hasKey: false, missing: 'Add the App password' });
    expect(() => s.update('nope', { enabled: true })).toThrow(/not found/);
  });

  it('кэш: повтор в пределах ttl не ходит наружу; сервис упал — старые данные лучше пустого виджета', async () => {
    const { s, db, tick, loads, breakIt } = setup({ defaultOn: true });
    s.update('mail', { key: 'secret' });
    await s.widget('mail');
    await s.widget('mail');
    expect(loads()).toBe(1);
    tick(61_000);
    breakIt();
    expect(await s.widget('mail')).toMatchObject({ ok: true, data: { unread: 3 } });
    expect(loads()).toBe(2);
    // без старых данных — понятная ошибка, а не 500
    db.settings.set('integration.mail.on', '0');
    s.update('mail', { enabled: true }); // сброс кэша
    expect(await s.widget('mail')).toEqual({ ok: false, error: 'server down' });
  });

  it('погода: сейчас, следующие 8 часов, окна дождя', () => {
    const hours = Array.from({ length: 48 }, (_, k) => `2026-11-17T${String(k % 24).padStart(2, '0')}:00`).map((t, k) => (k < 24 ? t : t.replace('17T', '18T')));
    const w = parseWeatherNow(
      {
        current: { time: '2026-11-17T14:15', temperature_2m: 7.6, apparent_temperature: 4.2, weather_code: 61 },
        hourly: { time: hours, precipitation_probability: hours.map((_, k) => (k >= 15 && k <= 16 ? 70 : 10)), wind_speed_10m: hours.map(() => 10), temperature_2m: hours.map((_, k) => k), weather_code: hours.map(() => 3) },
        daily: { time: ['2026-11-17', '2026-11-18'], weather_code: [61, 3], temperature_2m_max: [9, 8], temperature_2m_min: [3, 2], apparent_temperature_max: [7, 6], apparent_temperature_min: [1, 0], sunrise: ['2026-11-17T07:40', '2026-11-18T07:42'], sunset: ['2026-11-17T16:10', '2026-11-18T16:09'] },
      },
      'Berlin',
    );
    expect(w.now).toEqual({ temp: 8, feels: 4, word: 'rain' });
    expect(w.hours.map((h) => h.time)).toEqual(['15:00', '16:00', '17:00', '18:00', '19:00', '20:00', '21:00', '22:00']);
    expect(w.today.rain).toEqual(['15:00–17:00']);
    expect(w.tomorrow).toEqual({ min: 2, max: 8, word: 'cloudy' });
  });

  it('раскладка Home: сохраняется и проверяется', async () => {
    const { db, s } = setup();
    const app = Fastify();
    open.push(app);
    integrationRoutes(app, s, db.settings);
    await app.ready();
    expect((await app.inject('/home-layout')).json()).toBeNull();
    const layout = [{ id: 'needs', on: true }, { id: 'weather', on: false }];
    expect((await app.inject({ method: 'PUT', url: '/home-layout', payload: layout })).json()).toEqual(layout);
    expect((await app.inject('/home-layout')).json()).toEqual(layout);
    expect((await app.inject({ method: 'PUT', url: '/home-layout', payload: [{ id: '../x', on: true }] })).statusCode).toBeGreaterThanOrEqual(400);
    expect((await app.inject('/integrations')).json()).toMatchObject([{ id: 'mail', hasKey: false }]);
  });
});
