import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { transcribe, type VoiceConfig } from '../src/voice.ts';

const FAKE = fileURLToPath(new URL('fixtures/fake-whisper.mjs', import.meta.url));
const wav = Buffer.concat([Buffer.from('RIFF\0\0\0\0WAVEfmt '), Buffer.alloc(64)]);
const cfg = (model = 'ggml-small.bin'): VoiceConfig => ({ bin: process.execPath, prefix: [FAKE], model, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'kityz-voice-')), threads: 1 });
const msg = { type: 'voice.transcribe' as const, requestId: 'req1', language: 'auto', prompt: 'Dev, Life' };
const fetchOk = (async () => new Response(wav)) as unknown as typeof fetch;

describe('голос на раннере (6.1)', () => {
  it('скачал, распознал, файлы удалены', async () => {
    const c = cfg();
    const r = await transcribe(msg, c, { apiBase: 'http://x/', token: 't', fetch: fetchOk });
    expect(r).toEqual({ type: 'voice.result', requestId: 'req1', ok: true, text: 'напомни завтра в девять позвонить в банк', language: 'ru' });
    expect(fs.readdirSync(c.dir)).toEqual([]);
  });
  it('whisper упал, не WAV, ссылка 403 — ok:false, файлов нет', async () => {
    const c = cfg('ggml-crash.bin');
    expect(await transcribe(msg, c, { apiBase: 'http://x/', token: 't', fetch: fetchOk })).toMatchObject({ ok: false });
    expect(fs.readdirSync(c.dir)).toEqual([]);
    const bad = (async () => new Response('hello')) as unknown as typeof fetch;
    expect(await transcribe(msg, cfg(), { apiBase: 'http://x/', token: 't', fetch: bad })).toMatchObject({ ok: false, error: 'not a WAV recording' });
    const denied = (async () => new Response('no', { status: 403 })) as unknown as typeof fetch;
    expect(await transcribe(msg, cfg(), { apiBase: 'http://x/', token: 't', fetch: denied })).toMatchObject({ ok: false, error: 'download failed: HTTP 403' });
  });
});
