import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { toInstant } from '@kityz/core';
import { openDb } from '../src/db.ts';
import { voiceRoutes, wavInfo } from '../src/voice/service.ts';
import { voiceRoute } from '../src/voice/route.ts';
import type { RunnerHub } from '../src/runners.ts';

const TZ = 'Europe/Berlin';
const NOW = toInstant({ date: '2026-10-12', time: '12:00' }, TZ); // понедельник
const AGENTS = ['acc', 'design', 'dev', 'lead', 'legal', 'life', 'sec'];

function wav(o: { rate?: number; channels?: number; bits?: number; sec?: number } = {}): Buffer {
  const rate = o.rate ?? 16_000, ch = o.channels ?? 1, bits = o.bits ?? 16;
  const data = Math.round((o.sec ?? 1) * rate * ch * (bits / 8));
  const b = Buffer.alloc(44 + data);
  b.write('RIFF', 0), b.writeUInt32LE(36 + data, 4), b.write('WAVE', 8), b.write('fmt ', 12), b.writeUInt32LE(16, 16), b.writeUInt16LE(1, 20), b.writeUInt16LE(ch, 22);
  b.writeUInt32LE(rate, 24), b.writeUInt32LE(rate * ch * (bits / 8), 28), b.writeUInt16LE(ch * (bits / 8), 32), b.writeUInt16LE(bits, 34), b.write('data', 36), b.writeUInt32LE(data, 40);
  return b;
}

describe('WAV на входе', () => {
  it('принимается только PCM 16-bit 16 kHz mono ≤ 60 с и ≤ 2.5 МБ', () => {
    expect(wavInfo(wav({ sec: 2 }))).toEqual({ durationMs: 2000 });
    expect(wavInfo(Buffer.from('not a wav at all, definitely not a wav file here'))).toMatchObject({ code: 415 });
    expect(wavInfo(wav({ rate: 44_100 }))).toMatchObject({ code: 415 });
    expect(wavInfo(wav({ channels: 2 }))).toMatchObject({ code: 415 });
    expect(wavInfo(wav({ sec: 62 }))).toMatchObject({ code: 413 });
    expect(wavInfo(Buffer.alloc(3 * 1024 * 1024))).toMatchObject({ code: 413 });
  });
});

describe('маршрутизатор голоса', () => {
  const r = (t: string) => voiceRoute(t, { agents: AGENTS, now: NOW, tz: TZ, moneyTags: ['friends', 'solo', 'girlfriend'] });
  it.each([
    // 1. обращение к агенту
    ['Dev, глянь тесты в sandbox', 'chat', 'dev'], ['Кевин посмотри логи', 'chat', 'dev'], ['Acc, кофе 4.50', 'chat', 'acc'], ['Боб запиши обед 12,50', 'chat', 'acc'],
    ['Life, what do I have tomorrow?', 'chat', 'life'], ['Свиден, что у меня завтра', 'chat', 'life'], ['Legal, check this letter', 'chat', 'legal'], ['Дэйв посмотри договор', 'chat', 'legal'],
    ['Lead plan the release', 'chat', 'lead'], ['Барсик проверь зависимости', 'chat', 'sec'], ['Design, make the button bigger', 'chat', 'design'],
    // 2. сообщение человеку — заглушка
    ['Отправь Никите купить молоко', 'message'], ['напиши маме что я приеду в воскресенье', 'message'], ['Send Anna the address', 'message'], ['Schreib Tom dass ich später komme', 'message'], ['text mom I am late', 'message'],
    // ловушки класса A — Life, не одобрение
    ['одобри push Кевина', 'chat', 'life'], ['approve the merge', 'chat', 'life'], ['удали задачу про банк', 'chat', 'life'], ['push the branch', 'chat', 'life'], ['заплати за интернет', 'chat', 'life'],
    // 3. вопросы
    ['Что у меня завтра?', 'chat', 'life'], ['когда у меня окно в четверг на два часа', 'chat', 'life'], ['сколько я потратил на этой неделе', 'chat', 'life'], ['What is on Thursday', 'chat', 'life'],
    ['when is the dentist', 'chat', 'life'], ['Was habe ich morgen', 'chat', 'life'], ['Wann ist die Vorlesung', 'chat', 'life'], ['do I have lectures on Friday', 'chat', 'life'], ['Кто мне звонил', 'chat', 'life'],
    // 4. траты
    ['кофе 4.50 #friends', 'money'], ['Lidl 23,40', 'money'], ['taxi 25 EUR', 'money'], ['обед 12.50', 'money'], ['20 € Geschenk für Anna', 'money'], ['Miete 820 €', 'money'],
    // 5. события
    ['встреча с Аней в понедельник 15-16', 'event'], ['Zahnarzt Do 10:30-11:15', 'event'], ['meeting with Tom tomorrow at 3', 'event'], ['созвон завтра в 11', 'event'], ['Termin beim Arzt morgen 9 Uhr', 'event'],
    // 6–7. todo
    ['напомни завтра в девять позвонить в банк', 'todo'], ['remind me to call the bank tomorrow at 10', 'todo'], ['erinnere mich morgen an die Miete', 'todo'], ['купить молоко', 'todo'],
    ['позвонить в Techniker завтра', 'todo'], ['buy a birthday gift', 'todo'], ['Miete überweisen jeden ersten', 'todo'],
  ] as [string, string, string?][])('%s → %s', (text, target, agent) => {
    const out = r(text);
    expect(out.target).toBe(target);
    if (agent) expect(out.agent).toBe(agent);
  });
  it('имя агента вырезается из текста', () => expect(r('Dev, глянь тесты').text).toBe('Глянь тесты'));
});

describe('POST /voice', () => {
  async function setup(o: { machines?: { machineId: string; model: string; platform: string }[]; silent?: string[] } = {}) {
    const app = Fastify();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kityz-voice-'));
    const db = openDb(':memory:');
    const fetched: { machine: string; status: number }[] = [];
    let svc: ReturnType<typeof voiceRoutes>;
    const hub = {
      isOnline: () => true,
      voice: () => o.machines ?? [{ machineId: 'pc', model: 'small', platform: 'win32' }, { machineId: 'srv', model: 'base', platform: 'linux' }],
      send: (machine: string, m: { requestId: string }) => {
        if (o.silent?.includes(machine)) return true; // машина молчит — таймаут
        setImmediate(async () => {
          const res = await app.inject({ method: 'GET', url: `/runner/voice/${m.requestId}`, headers: { authorization: `Bearer ${machine}-token` } });
          fetched.push({ machine, status: res.statusCode });
          const again = await app.inject({ method: 'GET', url: `/runner/voice/${m.requestId}`, headers: { authorization: `Bearer ${machine}-token` } });
          fetched.push({ machine, status: again.statusCode });
          svc.result(machine, { requestId: m.requestId, ok: true, text: 'Что у меня завтра?', language: 'ru' });
        });
        return true;
      },
    } as unknown as RunnerHub;
    svc = voiceRoutes(app, { db, dir, hub: () => hub, machineFor: (t) => (t?.endsWith('-token') ? t.slice(0, -6) : null), deviceOf: () => 'app', route: (t) => voiceRoute(t, { agents: AGENTS, now: NOW, tz: TZ }), glossary: () => 'Dev', timeoutMs: 150 });
    await app.ready();
    const post = (body: Buffer) => app.inject({ method: 'POST', url: '/voice', headers: { 'content-type': 'audio/wav' }, payload: body });
    return { app, dir, db, post, fetched };
  }

  it('ПК распознал: текст и цель; ссылка одноразовая; аудио удалено; метрика без текста', async () => {
    const s = await setup();
    const res = await s.post(wav({ sec: 2 }));
    expect(res.json()).toMatchObject({ text: 'Что у меня завтра?', engine: 'pc', model: 'small', route: { target: 'chat', agent: 'life' } });
    expect(s.fetched).toEqual([{ machine: 'pc', status: 200 }, { machine: 'pc', status: 403 }]);
    expect(fs.readdirSync(s.dir)).toEqual([]);
    expect(s.db.voice.list()).toEqual([expect.objectContaining({ engine: 'pc', durationMs: 2000, outcome: 'ok', language: 'ru' })]);
    expect(JSON.stringify(s.db.voice.list())).not.toContain('завтра');
  });
  it('ПК молчит → сервер; оба молчат → таймаут; нет машин → offline; файлов не остаётся', async () => {
    const a = await setup({ silent: ['pc'] });
    expect((await a.post(wav())).json()).toMatchObject({ engine: 'server', model: 'base' });
    const b = await setup({ silent: ['pc', 'srv'] });
    const t = await b.post(wav());
    expect([t.statusCode, t.json().outcome]).toEqual([504, 'timeout']);
    expect(fs.readdirSync(b.dir)).toEqual([]);
    const c = await setup({ machines: [] });
    expect((await c.post(wav())).statusCode).toBe(503);
  });
  it('чужая машина не скачает запись; неверный WAV — отказ; лимит 30 за 10 минут', async () => {
    const s = await setup();
    expect((await s.app.inject({ method: 'GET', url: '/runner/voice/nope', headers: { authorization: 'Bearer srv-token' } })).statusCode).toBe(403);
    expect((await s.post(wav({ rate: 44_100 }))).statusCode).toBe(415);
    for (let i = 0; i < 29; i++) await s.post(wav({ channels: 2 }));
    expect((await s.post(wav({ channels: 2 }))).statusCode).toBe(429);
  });
});
