import { describe, expect, it } from 'vitest';
import { encodeWav, finish, resample } from '../src/voice/recorder.ts';

const sine = (hz: number, rate: number, sec: number, amp = 0.5) => Float32Array.from({ length: Math.round(rate * sec) }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / rate));
const crossings = (s: Float32Array) => s.reduce((n, x, i) => (i && Math.sign(x) !== Math.sign(s[i - 1]!) ? n + 1 : n), 0);

describe('запись голоса (6.1)', () => {
  it('48 → 16 kHz: длина втрое короче, частота тона сохраняется', () => {
    const out = resample(sine(440, 48_000, 1), 48_000);
    expect(out.length).toBe(16_000);
    expect(Math.abs(crossings(out) - 880)).toBeLessThanOrEqual(4);
  });
  it('WAV: RIFF, PCM 16-bit, 16 kHz, mono, размер данных', () => {
    const w = encodeWav(new Float32Array([0, 1, -1, 0.5]));
    const v = new DataView(w.buffer);
    const s = (o: number, n: number) => String.fromCharCode(...w.slice(o, o + n));
    expect([s(0, 4), s(8, 4), s(12, 4), s(36, 4)]).toEqual(['RIFF', 'WAVE', 'fmt ', 'data']);
    expect([v.getUint16(20, true), v.getUint16(22, true), v.getUint32(24, true), v.getUint16(34, true), v.getUint32(40, true)]).toEqual([1, 1, 16_000, 16, 8]);
    expect([v.getInt16(46, true), v.getInt16(48, true)]).toEqual([32767, -32767]);
  });
  it('тишина и короче 0.4 с — без отправки; речь — WAV', () => {
    expect(finish([sine(300, 48_000, 0.3)], 48_000, 300)).toEqual({ empty: "Didn't catch that" });
    expect(finish([new Float32Array(48_000)], 48_000, 1_000)).toEqual({ empty: "Didn't catch that" });
    const ok = finish([sine(300, 48_000, 1)], 48_000, 1_000);
    expect('wav' in ok && ok.wav.length).toBe(44 + 16_000 * 2);
  });
});
