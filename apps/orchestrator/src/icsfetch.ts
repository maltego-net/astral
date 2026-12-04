// Загрузка iCal по ссылке, которую дал человек (5.3) — защита от SSRF: каждый IP хоста проверяется до соединения
// и на каждом редиректе, соединение идёт на проверенный IP (без DNS-rebinding), только https, ≤ 5 редиректов,
// 15 с, ≤ 5 МБ, text/calendar | text/plain, ETag / Last-Modified. Ошибки — без URL (ссылка — секрет).
import dns from 'node:dns/promises';
import https from 'node:https';
import net from 'node:net';
import type { IncomingHttpHeaders } from 'node:http';
import type { Readable } from 'node:stream';

export const ICS_LIMITS = { maxBytes: 5 * 1024 * 1024, timeoutMs: 15_000, redirects: 5 };

// два списка: BlockList сверяет IPv4 и с правилом ::ffff:0:0/96 — в общем списке был бы запрещён весь IPv4
const deny4 = new net.BlockList();
const deny6 = new net.BlockList();
for (const [n, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]] as const) deny4.addSubnet(n, p, 'ipv4');
// ::/127 — неуказанный и loopback; ::ffff:0:0/96 — IPv4-mapped (в любом виде); 64:ff9b::/96 — NAT64; ULA, link-local, multicast
for (const [n, p] of [['::', 127], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]] as const) deny6.addSubnet(n, p, 'ipv6');

/** Не публичный адрес: loopback, private, CGNAT/tailnet, link-local (и metadata 169.254.169.254), ULA, IPv4-mapped IPv6. */
export function blockedIp(ip: string): boolean {
  if (net.isIPv4(ip)) return deny4.check(ip, 'ipv4');
  if (net.isIPv6(ip)) return deny6.check(ip, 'ipv6');
  return true;
}

export interface Addr {
  address: string;
  family: number;
}
export interface IcsResponse {
  statusCode: number;
  headers: IncomingHttpHeaders;
  body: Readable;
}
export interface IcsDeps {
  resolve?: (host: string) => Promise<Addr[]>;
  /** Запрос на уже проверенный IP; тесты подменяют сеть. */
  open?: (url: URL, ip: Addr, headers: Record<string, string>, signal: AbortSignal) => Promise<IcsResponse>;
}
export type IcsResult = { status: 304 } | { status: 200; body: string; etag: string | null; lastModified: string | null };

const fail = (message: string) => Object.assign(new Error(message), { statusCode: 400 });

/** `webcal://` → `https://`; только https и без логина в ссылке. */
export function normalizeIcsUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw.trim().replace(/^webcals?:\/\//i, 'https://'));
  } catch {
    throw fail('This is not a calendar link');
  }
  if (u.protocol !== 'https:') throw fail('Only https calendar links are accepted');
  if (u.username || u.password) throw fail('Remove the login from the link');
  return u;
}

/** Все адреса хоста — публичные; соединяемся с первым (pinning). */
async function pin(url: URL, resolve: (host: string) => Promise<Addr[]>): Promise<Addr> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let addrs: Addr[];
  if (net.isIP(host)) addrs = [{ address: host, family: net.isIP(host) }];
  else {
    try {
      addrs = await resolve(host);
    } catch {
      throw fail("The calendar server's name does not resolve");
    }
  }
  if (!addrs.length) throw fail("The calendar server's name does not resolve");
  if (addrs.some((a) => blockedIp(a.address))) throw fail('The calendar link points to a private or local network address');
  return addrs[0]!;
}

const httpsOpen: NonNullable<IcsDeps['open']> = (url, ip, headers, signal) =>
  new Promise((resolve, reject) => {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const req = https.request(
      {
        hostname: host,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        headers,
        signal,
        agent: false, // без пула: каждое соединение — на только что проверенный IP
        ...(!net.isIP(host) && { servername: host }),
        // pinning: резолвер Node не спрашиваем, сертификат проверяется по имени хоста
        lookup: ((_h: string, opts: { all?: boolean }, cb: (...a: unknown[]) => void) => (opts?.all ? cb(null, [ip]) : cb(null, ip.address, ip.family))) as never,
      },
      (res) => resolve({ statusCode: res.statusCode ?? 0, headers: res.headers, body: res }),
    );
    req.on('error', reject);
    req.end();
  });

async function readCapped(body: Readable, max: number): Promise<string> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of body) {
    n += (c as Buffer).length;
    if (n > max) {
      body.destroy();
      throw fail('The calendar file is larger than 5 MB');
    }
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function fetchIcs(raw: string, cond: { etag?: string | null; lastModified?: string | null } = {}, deps: IcsDeps = {}): Promise<IcsResult> {
  const resolve = deps.resolve ?? ((h: string) => dns.lookup(h, { all: true, verbatim: true }));
  const open = deps.open ?? httpsOpen;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ICS_LIMITS.timeoutMs);
  const headers: Record<string, string> = {
    'user-agent': 'Kityz calendar (read-only)',
    accept: 'text/calendar, text/plain;q=0.9',
    ...(cond.etag && { 'if-none-match': cond.etag }),
    ...(cond.lastModified && { 'if-modified-since': cond.lastModified }),
  };
  try {
    let url = normalizeIcsUrl(raw);
    for (let hop = 0; ; hop++) {
      const ip = await pin(url, resolve);
      const res = await open(url, ip, headers, ac.signal);
      if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
        res.body.resume();
        if (hop >= ICS_LIMITS.redirects) throw fail('Too many redirects');
        const loc = res.headers.location;
        if (!loc) throw fail('The calendar server redirects nowhere');
        url = new URL(loc, url);
        if (url.protocol !== 'https:') throw fail('The calendar redirects to a non-https address');
        continue;
      }
      if (res.statusCode === 304) return res.body.resume(), { status: 304 };
      if (res.statusCode !== 200) {
        res.body.resume();
        throw fail(res.statusCode === 404 || res.statusCode === 410 ? `Not found (${res.statusCode}) — the link was reset or deleted` : `The calendar server answered ${res.statusCode}`);
      }
      const type = String(res.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
      if (type !== 'text/calendar' && type !== 'text/plain') {
        res.body.resume();
        throw fail(`This is not a calendar file (${type || 'no content type'})`);
      }
      const body = await readCapped(res.body, ICS_LIMITS.maxBytes);
      const h = (k: string) => (typeof res.headers[k] === 'string' ? (res.headers[k] as string) : null);
      return { status: 200, body, etag: h('etag'), lastModified: h('last-modified') };
    }
  } catch (e) {
    if (ac.signal.aborted) throw fail('The calendar did not answer in 15 s');
    const err = e as Error & { statusCode?: number; code?: string };
    if (err.statusCode) throw err;
    // сетевые ошибки Node могут содержать адрес — наружу только код
    throw fail(`Could not load the calendar${err.code ? ` (${err.code})` : ''}`);
  } finally {
    clearTimeout(timer);
  }
}
