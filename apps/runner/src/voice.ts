// Голос (6.1): раннер — доверенная часть — распознаёт запись локальным whisper.cpp. WAV скачивается по одноразовой
// ссылке, лежит во временном файле только пользователя и удаляется в finally вместе с результатом whisper.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { OrchestratorMessage, RunnerMessage } from '@kityz/core';

const run = promisify(execFile);
export const VOICE_MAX_BYTES = 2.5 * 1024 * 1024;
const TIMEOUT_MS = 20_000;

export interface VoiceConfig {
  /** whisper-cli(.exe) из закреплённого релиза (scripts/whisper/setup.*). */
  bin: string;
  /** ggml-<model>.bin */
  model: string;
  /** Временные WAV: ~/.kityz/voice. */
  dir: string;
  threads: number;
  /** Тесты: аргументы перед своими (заглушка whisper — node-скрипт). */
  prefix?: string[];
}

/** whisper установлен? Папка по умолчанию — %LOCALAPPDATA%\kityz\whisper или ~/.local/share/kityz/whisper; модель — WHISPER_MODEL или первая найденная. */
export function findWhisper(dir?: string, model = 'small'): VoiceConfig | null {
  const base = dir ?? (process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA ?? os.homedir(), 'kityz', 'whisper') : path.join(os.homedir(), '.local', 'share', 'kityz', 'whisper'));
  const bin = path.join(base, process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli');
  if (!fs.existsSync(bin)) return null;
  const models = fs.readdirSync(base).filter((f) => /^ggml-[\w.-]+\.bin$/.test(f));
  const pick = models.find((f) => f === `ggml-${model}.bin`) ?? models.sort()[0];
  if (!pick) return null;
  // физические ядра ≈ логические / 2; одно оставляем системе: фраза короткая, а скорость заметна сразу
  return { bin, model: path.join(base, pick), dir: path.join(os.homedir(), '.kityz', 'voice'), threads: Math.max(2, Math.floor(os.cpus().length / 2) - 1) };
}

export const modelName = (c: VoiceConfig) => path.basename(c.model).replace(/^ggml-|\.bin$/g, '');

/** Уборка при старте раннера: от прошлых падений ничего не остаётся. */
export function clearVoiceDir(c: VoiceConfig) {
  fs.rmSync(c.dir, { recursive: true, force: true });
  fs.mkdirSync(c.dir, { recursive: true, mode: 0o700 });
}

/** Скачать → проверить → whisper → удалить. Ошибка — `ok: false` с текстом, без исключений наружу. */
export async function transcribe(m: Extract<OrchestratorMessage, { type: 'voice.transcribe' }>, c: VoiceConfig, o: { apiBase: string; token: string; fetch?: typeof fetch }): Promise<RunnerMessage> {
  const base = path.join(c.dir, m.requestId);
  const wav = `${base}.wav`;
  try {
    const res = await (o.fetch ?? fetch)(new URL(`runner/voice/${m.requestId}`, o.apiBase), { headers: { authorization: `Bearer ${o.token}` }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > VOICE_MAX_BYTES || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') throw new Error('not a WAV recording');
    fs.mkdirSync(c.dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(wav, buf, { mode: 0o600 });
    // -oj: язык и текст в JSON рядом с файлом; -nt: без таймстемпов; -np: без служебного вывода
    await run(c.bin, [...(c.prefix ?? []), '-m', c.model, '-f', wav, '-l', m.language, '-t', String(c.threads), '-nt', '-np', '-oj', '-of', base, ...(m.prompt ? ['--prompt', m.prompt] : [])], { timeout: TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024, env: { ...process.env, LD_LIBRARY_PATH: path.dirname(c.bin) } });
    const out = JSON.parse(fs.readFileSync(`${base}.json`, 'utf8')) as { result?: { language?: string }; transcription?: { text: string }[] };
    const text = (out.transcription ?? []).map((t) => t.text).join(' ').replace(/\s+/g, ' ').trim();
    return { type: 'voice.result', requestId: m.requestId, ok: true, text: text.slice(0, 4_000), ...(out.result?.language && { language: out.result.language.slice(0, 8) }) };
  } catch (e) {
    const err = e as Error & { killed?: boolean };
    return { type: 'voice.result', requestId: m.requestId, ok: false, error: (err.killed ? 'whisper timed out' : err.message).slice(0, 500) };
  } finally {
    for (const f of [wav, `${base}.json`]) fs.rmSync(f, { force: true });
  }
}
