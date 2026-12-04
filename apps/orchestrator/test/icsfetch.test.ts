// Загрузка iCal (5.3): SSRF — запрещённые диапазоны, редирект на 127.0.0.1, pinning при DNS-rebinding; лимиты и ETag.
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { blockedIp, fetchIcs, normalizeIcsUrl, type Addr, type IcsResponse } from '../src/icsfetch.ts';

const PUBLIC: Addr = { address: '93.184.216.34', family: 4 };
const ok = (body = 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n', headers: Record<string, string> = {}): IcsResponse => ({
  statusCode: 200,
  headers: { 'content-type': 'text/calendar; charset=utf-8', ...headers },
  body: Readable.from([Buffer.from(body)]),
});
const redirect = (location: string): IcsResponse => ({ statusCode: 302, headers: { location }, body: Readable.from([]) });

describe('blockedIp', () => {
  it.each([
    '127.0.0.1', '127.1.2.3', '10.0.0.5', '172.16.0.1', '172.31.255.255', '192.168.1.10', '100.64.0.1', '100.90.1.1', '100.127.255.255',
    '169.254.169.254', '169.254.1.1', '0.0.0.0', '224.0.0.1', '255.255.255.255',
    '::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '64:ff9b::7f00:1', 'ff02::1', 'not-an-ip',
  ])('%s — запрещён', (ip) => expect(blockedIp(ip)).toBe(true));
  it.each(['93.184.216.34', '8.8.8.8', '100.128.0.1', '172.32.0.1', '2606:4700::1111'])('%s — публичный', (ip) => expect(blockedIp(ip)).toBe(false));
});

describe('fetchIcs', () => {
  it('webcal → https; http и логин в ссылке — отказ', () => {
    expect(normalizeIcsUrl('webcal://calendar.example.com/a.ics').href).toBe('https://calendar.example.com/a.ics');
    expect(() => normalizeIcsUrl('http://calendar.example.com/a.ics')).toThrow(/Only https/);
    expect(() => normalizeIcsUrl('https://u:p@calendar.example.com/a.ics')).toThrow(/login/);
  });

  it('IP-литерал и имя, которое резолвится в приватный адрес, — без соединения', async () => {
    const open = () => Promise.reject(new Error('must not connect'));
    await expect(fetchIcs('https://127.0.0.1/a.ics', {}, { open })).rejects.toThrow(/private or local/);
    await expect(fetchIcs('https://[::1]/a.ics', {}, { open })).rejects.toThrow(/private or local/);
    // хотя бы один адрес из списка приватный — отказ
    await expect(fetchIcs('https://evil.example/a.ics', {}, { resolve: async () => [PUBLIC, { address: '10.0.0.1', family: 4 }], open })).rejects.toThrow(/private or local/);
  });

  it('редирект на 127.0.0.1 и на http — отказ; больше 5 редиректов — отказ', async () => {
    const resolve = async () => [PUBLIC];
    await expect(fetchIcs('https://cal.example/a.ics', {}, { resolve, open: async () => redirect('https://127.0.0.1/admin') })).rejects.toThrow(/private or local/);
    await expect(fetchIcs('https://cal.example/a.ics', {}, { resolve, open: async () => redirect('http://cal.example/a.ics') })).rejects.toThrow(/non-https/);
    let n = 0;
    await expect(fetchIcs('https://cal.example/a.ics', {}, { resolve, open: async () => redirect(`/r${++n}`) })).rejects.toThrow(/Too many redirects/);
    expect(n).toBe(6);
  });

  it('pinning: DNS сначала отвечает публичным, потом приватным — соединение идёт на проверенный IP, резолвер спрошен один раз', async () => {
    let calls = 0;
    const resolve = async () => (++calls === 1 ? [PUBLIC] : [{ address: '127.0.0.1', family: 4 }]);
    const seen: string[] = [];
    const r = await fetchIcs('https://cal.example/a.ics', {}, { resolve, open: async (_u, ip) => (seen.push(ip.address), ok()) });
    expect(r.status).toBe(200);
    expect(seen).toEqual([PUBLIC.address]);
    expect(calls).toBe(1);
  });

  it('6 МБ — обрыв; не календарь — отказ; 404 — понятная ошибка без ссылки', async () => {
    const resolve = async () => [PUBLIC];
    const big = Readable.from((function* () {
      for (let i = 0; i < 6; i++) yield Buffer.alloc(1024 * 1024, 65);
    })());
    await expect(fetchIcs('https://cal.example/secret-marker.ics', {}, { resolve, open: async () => ({ statusCode: 200, headers: { 'content-type': 'text/calendar' }, body: big }) })).rejects.toThrow(/larger than 5 MB/);
    await expect(fetchIcs('https://cal.example/a.ics', {}, { resolve, open: async () => ok('<html>', { 'content-type': 'text/html' }) })).rejects.toThrow(/not a calendar file/);
    const e = await fetchIcs('https://cal.example/secret-marker.ics', {}, { resolve, open: async () => ({ statusCode: 404, headers: {}, body: Readable.from([]) }) }).catch((x: Error) => x);
    expect((e as Error).message).toMatch(/Not found \(404\)/);
    expect((e as Error).message).not.toContain('secret-marker');
  });

  it('ETag и Last-Modified уходят в запрос; 304 — без тела', async () => {
    let sent: Record<string, string> = {};
    const r = await fetchIcs('https://cal.example/a.ics', { etag: '"v1"', lastModified: 'Mon, 05 Oct 2026 08:00:00 GMT' }, { resolve: async () => [PUBLIC], open: async (_u, _ip, h) => ((sent = h), { statusCode: 304, headers: {}, body: Readable.from([]) }) });
    expect(r).toEqual({ status: 304 });
    expect(sent).toMatchObject({ 'if-none-match': '"v1"', 'if-modified-since': 'Mon, 05 Oct 2026 08:00:00 GMT' });
  });

  it('сетевая ошибка — только код, без адреса', async () => {
    const e = await fetchIcs('https://cal.example/secret-marker.ics', {}, { resolve: async () => [PUBLIC], open: async () => Promise.reject(Object.assign(new Error('connect ECONNREFUSED 93.184.216.34:443 /secret-marker.ics'), { code: 'ECONNREFUSED' })) }).catch((x: Error) => x);
    expect((e as Error).message).toBe('Could not load the calendar (ECONNREFUSED)');
  });
});
