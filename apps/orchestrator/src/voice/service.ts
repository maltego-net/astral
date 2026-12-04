// Голос (6.1): POST /voice (WAV 16 kHz mono) → раннер с whisper забирает запись по одноразовой ссылке → текст и цель.
// Аудио живёт только во временном файле 0600: удаляется при любом исходе и по TTL 2 мин. Текст не логируется и не хранится.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { bearer } from '../auth.ts';
import type { Db } from '../db.ts';
import type { RunnerHub } from '../runners.ts';
import type { VoiceRoute } from './route.ts';

export const VOICE_MAX_BYTES = 2.5 * 1024 * 1024;
const MAX_MS = 61_000;
const TTL_MS = 2 * 60_000;
const LINK_MS = 60_000;
const PER_10_MIN = 30;

/** Строгий разбор WAV: PCM 16-bit, 16 kHz, mono; длительность в мс или текст отказа. */
export function wavInfo(b: Buffer): { durationMs: number } | { error: string; code: 413 | 415 } {
  if (b.length > VOICE_MAX_BYTES) return { error: 'the recording is larger than 2.5 MB', code: 413 };
  if (b.length < 44 || b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') return { error: 'not a WAV file', code: 415 };
  let p = 12;
  let fmt: { format: number; channels: number; rate: number; bits: number } | null = null;
  while (p + 8 <= b.length) {
    const id = b.toString('ascii', p, p + 4);
    const size = b.readUInt32LE(p + 4);
    if (id === 'fmt ') fmt = { format: b.readUInt16LE(p + 8), channels: b.readUInt16LE(p + 10), rate: b.readUInt32LE(p + 12), bits: b.readUInt16LE(p + 22) };
    if (id === 'data') {
      if (!fmt || fmt.format !== 1 || fmt.channels !== 1 || fmt.rate !== 16_000 || fmt.bits !== 16) return { error: 'expected PCM 16-bit, 16 kHz, mono', code: 415 };
      const durationMs = Math.round((Math.min(size, b.length - p - 8) / 32_000) * 1000);
      return durationMs > MAX_MS ? { error: 'the recording is longer than 60 s', code: 413 } : { durationMs };
    }
    p += 8 + size + (size % 2);
  }
  return { error: 'the WAV has no audio data', code: 415 };
}

export interface VoiceDeps {
  db: Db;
  /** data/voice — временные записи. */
  dir: string;
  hub: () => RunnerHub;
  machineFor: (token: string | undefined) => string | null;
  /** Кто прислал: app или имя устройства (лимит частоты, метрики). */
  deviceOf: (token: string | undefined) => string;
  route: (text: string) => VoiceRoute;
  /** Глоссарий для whisper: агенты, списки, частые магазины. */
  glossary: () => string;
  timeoutMs?: number;
  now?: () => number;
}

interface Pending {
  machine: string;
  file: string;
  fetched: boolean;
  sentAt: number;
  done: (r: { ok: boolean; text?: string | undefined; language?: string | undefined; error?: string | undefined } | null) => void;
}

export function voiceRoutes(app: FastifyInstance, d: VoiceDeps) {
  const now = d.now ?? Date.now;
  const timeout = d.timeoutMs ?? 20_000;
  const pending = new Map<string, Pending>();
  const recent = new Map<string, number[]>(); // устройство → время запросов
  fs.rmSync(d.dir, { recursive: true, force: true }); // уборка при старте: от прошлых падений ничего не остаётся
  fs.mkdirSync(d.dir, { recursive: true, mode: 0o700 });
  const sweep = setInterval(() => {
    for (const f of fs.readdirSync(d.dir)) {
      const abs = path.join(d.dir, f);
      if (now() - (fs.statSync(abs, { throwIfNoEntry: false })?.mtimeMs ?? now()) > TTL_MS) fs.rmSync(abs, { force: true });
    }
  }, 30_000);
  sweep.unref();
  app.addHook('onClose', async () => clearInterval(sweep));

  app.addContentTypeParser('audio/wav', { parseAs: 'buffer', bodyLimit: VOICE_MAX_BYTES + 1024 }, (_req, body, done) => done(null, body));

  /** Одна попытка на машине: отправить задачу, ждать результат не дольше timeout. */
  function attempt(requestId: string, file: string, machine: string, language: string) {
    return new Promise<Parameters<Pending['done']>[0]>((resolve) => {
      const timer = setTimeout(() => (pending.delete(requestId), resolve(null)), timeout);
      pending.set(requestId, { machine, file, fetched: false, sentAt: now(), done: (r) => (clearTimeout(timer), pending.delete(requestId), resolve(r)) });
      if (!d.hub().send(machine, { type: 'voice.transcribe', requestId, language, prompt: language === 'ru' || language === 'auto' ? d.glossary().slice(0, 600) : '' })) pending.get(requestId)?.done(null);
    });
  }

  app.post('/voice', async (req, reply) => {
    const body = req.body as Buffer;
    const device = d.deviceOf(bearer(req.headers.authorization));
    const t = now();
    const times = (recent.get(device) ?? []).filter((x) => t - x < 10 * 60_000);
    if (times.length >= PER_10_MIN) return reply.code(429).send({ error: `Voice limit: ${PER_10_MIN} recordings per 10 minutes` });
    recent.set(device, [...times, t]);
    if (!Buffer.isBuffer(body)) return reply.code(415).send({ error: 'send audio/wav' });
    const info = wavInfo(body);
    if ('error' in info) return reply.code(info.code).send({ error: info.error });
    const language = z.enum(['auto', 'ru', 'de', 'en']).catch('auto').parse((req.query as { lang?: string }).lang);
    const id = randomUUID().replace(/-/g, '');
    const file = path.join(d.dir, `${id}.wav`);
    const record = (o: { engine?: string; model?: string; language?: string | undefined; outcome: string }) =>
      d.db.voice.add({ id, device, durationMs: info.durationMs, engine: o.engine ?? null, model: o.model ?? null, language: o.language ?? null, latencyMs: now() - t, outcome: o.outcome });
    const machines = d.hub().voice();
    if (!machines.length) {
      record({ outcome: 'offline' });
      return reply.code(503).send({ error: 'Voice is offline — use the keyboard mic (iOS dictation)', outcome: 'offline' });
    }
    fs.writeFileSync(file, body, { mode: 0o600 });
    try {
      // ПК первым; не ответил или ошибся — один раз следующая машина (сервер)
      for (const [i, m] of machines.slice(0, 2).entries()) {
        const r = await attempt(id, file, m.machineId, language);
        if (r?.ok) {
          const text = (r.text ?? '').trim();
          record({ engine: m.machineId, model: m.model, language: r.language, outcome: text ? 'ok' : 'empty' });
          if (!text) return reply.code(422).send({ error: "Didn't catch that", outcome: 'empty' });
          return { text, language: r.language ?? null, engine: m.platform === 'win32' ? 'pc' : 'server', model: m.model, route: d.route(text) };
        }
        if (i === Math.min(machines.length, 2) - 1) {
          record({ engine: m.machineId, model: m.model, outcome: r ? 'error' : 'timeout' });
          return reply.code(r ? 502 : 504).send({ error: r ? `Recognition failed: ${r.error ?? 'unknown error'}` : 'Recognition took too long', outcome: r ? 'error' : 'timeout' });
        }
      }
      return reply.code(503).send({ error: 'Voice is offline' });
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  /** Раннеру: запись по одноразовой ссылке — только своей машине, один раз, не позже 60 с. */
  app.get('/runner/voice/:id', async (req, reply) => {
    const machine = d.machineFor(bearer(req.headers.authorization));
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const p = pending.get(id);
    if (!machine || !p || p.machine !== machine || p.fetched || now() - p.sentAt > LINK_MS || !fs.existsSync(p.file)) return reply.code(403).send({ error: 'not your recording' });
    p.fetched = true;
    return reply.header('content-type', 'audio/wav').send(fs.readFileSync(p.file));
  });

  app.get('/voice/status', async () => {
    const m = d.hub().voice();
    return { available: m.length > 0, engines: m.map((x) => ({ engine: x.platform === 'win32' ? 'pc' : 'server', model: x.model })) };
  });

  return {
    /** Раннер прислал voice.result: принимаем только от машины, которой отправили. */
    result(machineId: string, m: { requestId: string; ok: boolean; text?: string | undefined; language?: string | undefined; error?: string | undefined }) {
      const p = pending.get(m.requestId);
      if (p && p.machine === machineId) p.done(m);
    },
  };
}
