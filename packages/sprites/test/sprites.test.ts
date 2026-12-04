// Шаги 4.2–4.3: контракт manifest v2, валидатор, заглушки, halo, перекраска, машина состояний на фейковом времени.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { AgentEvent, type AgentEventType } from '@kityz/core';
import { EVENT_STATE, ManifestV2, createCat, frameAt, gazeSector, haloMask, manifest as m, recolor, reduce, MIN_DWELL_MS, RUN_MS, type CatState, type Input } from '../src/index.ts';
import { checkSheet, checkSounds } from '../src/check.ts';
import { placeholderSheet, sheetSize } from '../src/placeholder.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const palette = JSON.parse(fs.readFileSync(path.join(ROOT, 'palette.json'), 'utf8'));

describe('manifest v2', () => {
  it('валидный проходит; неизвестное поле, неизвестный клип в states и лишнее событие — ошибки', () => {
    expect(ManifestV2.safeParse(raw).success).toBe(true);
    expect(ManifestV2.safeParse({ ...raw, colour: 1 }).success).toBe(false);
    expect(ManifestV2.safeParse({ ...raw, states: { ...raw.states, idle: { loop: 'nope' } } }).success).toBe(false);
    expect(ManifestV2.safeParse({ ...raw, events: { ...raw.events, engine_switch: 'switch' } }).success).toBe(false);
    const { done: _, ...missing } = raw.events;
    expect(ManifestV2.safeParse({ ...raw, events: missing }).success).toBe(false);
  });
  it('каждое AgentEvent смаплено на состояние; ошейник без цветов движков', () => {
    for (const o of AgentEvent.options) expect(m.states[EVENT_STATE[o.shape.type.value as AgentEventType]], o.shape.type.value).toBeDefined();
    expect(EVENT_STATE.engine_switched).toBe('switch');
    expect(raw.collar).toEqual({ keyColor: '#FF00FF' });
  });
});

describe('заглушки и валидатор', () => {
  const sheet = () => placeholderSheet(m, palette, 'kevin');
  it('заглушка проходит проверку: размеры по контракту, ключевой цвет есть', () => {
    const png = sheet();
    expect({ width: png.width, height: png.height }).toEqual(sheetSize(m, 'kevin'));
    expect(checkSheet(png, m, 'kevin')).toEqual([]);
  });
  it('лист короче, нет ключевого цвета, полупрозрачные пиксели, одинаковые кадры gaze', () => {
    const short = new PNG({ width: 64, height: 64 });
    expect(checkSheet(short, m, 'kevin').join('\n')).toMatch(/clip sit: sheet is 64px wide[\s\S]*row 15 is outside/);

    const noKey = sheet();
    for (let i = 0; i < noKey.data.length; i += 4) if (noKey.data[i] === 255 && noKey.data[i + 1] === 0 && noKey.data[i + 2] === 255) noKey.data[i + 1] = 1;
    expect(checkSheet(noKey, m, 'kevin').join('\n')).toMatch(/clip sit: no collar key color/);

    const semi = sheet();
    semi.data[(40 * semi.width + 16) * 4 + 3] = 128;
    expect(checkSheet(semi, m, 'kevin').join('\n')).toMatch(/1 semi-transparent pixels/);

    const gaze = sheet();
    const g = m.clips.gaze!;
    const [fw, fh] = m.frameSize; // размеры — из manifest (арт 64 px)
    const row = g.row * fh;
    for (let f = 1; f < 5; f++) for (let y = 0; y < fh; y++) gaze.data.copyWithin(((row + y) * gaze.width + f * fw) * 4, ((row + y) * gaze.width) * 4, ((row + y) * gaze.width + fw) * 4);
    expect(checkSheet(gaze, m, 'kevin').join('\n')).toMatch(/frame "left" looks the same as "center"/);
  });
  it('звук не экспортирован — предупреждение', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kityz-snd-'));
    fs.mkdirSync(path.join(dir, 'sounds'));
    fs.writeFileSync(path.join(dir, 'sounds', 'sounds.ts'), `export const SOUNDS = { meow: 1, purr: 1, hiss: 1, mug_break: 1, whoosh: 1, mrrr: 1 };`);
    expect(checkSounds(m, dir)).toEqual(['sound "click" is not exported from sounds/sounds.ts']);
    fs.rmSync(dir, { recursive: true });
  });
});

describe('пиксели', () => {
  it('halo-маска: дилатация альфы на 1 px (8 соседей)', () => {
    const data = new Uint8Array(5 * 5 * 4);
    data[(2 * 5 + 2) * 4 + 3] = 255; // один пиксель в центре
    expect([...haloMask(data, 5, 5)].join('')).toBe('0000001110010100111000000');
  });
  it('перекраска ключевого цвета в цвет движка, остальное не тронуто', () => {
    const data = new Uint8Array([255, 0, 255, 255, 255, 0, 255, 0, 10, 20, 30, 255]);
    expect([...recolor(data, [255, 0, 255], [179, 157, 255])]).toEqual([179, 157, 255, 255, 255, 0, 255, 0, 10, 20, 30, 255]);
  });
});

describe('машина состояний', () => {
  const T = 1_000_000;
  const run = (s: CatState, inputs: [number, Input][]) => inputs.reduce((acc, [t, i]) => reduce(acc, i, T + t, m), s);
  const ev = (e: AgentEvent): Input => ({ t: 'event', e });
  const at = (s: CatState, t: number) => frameAt(s, T + t, m);
  const kevin = () => reduce(createCat('dev', T), { t: 'engine', engine: 'claude' }, T, m);

  it('события → клипы; waiting прерывает работу и не прерывается ею', () => {
    let s = run(kevin(), [[0, ev({ type: 'reading', path: 'a' })]]);
    expect(at(s, 0).clip).toBe('read');
    s = run(s, [[100, ev({ type: 'needs_approval', action: 'x' })], [200, ev({ type: 'editing' })]]);
    expect(at(s, 300).clip).toBe('wait'); // работа сразу после вопроса не снимает ожидание (dwell)
    s = run(s, [[2000, ev({ type: 'limit_reached' })]]);
    expect(at(s, 2000)).toMatchObject({ clip: 'sleep', muted: true });
  });

  it('dwell: 10 событий за 300 мс → одна смена, побеждает последнее', () => {
    const kinds = ['reading', 'editing', 'running', 'thinking'] as const;
    let s = run(kevin(), [[0, ev({ type: 'thinking' })]]);
    s = run(s, Array.from({ length: 10 }, (_, i) => [i * 30, ev({ type: kinds[i % 4]! })] as [number, Input]));
    expect(at(s, 400).clip).toBe('think');
    expect(at(s, MIN_DWELL_MS + 1).clip).toBe('type'); // 10-е событие (i=9) — editing
  });

  it('разовый клип доигрывается и возвращается в текущее состояние; очередь схлопывается; ошейник меняется на collarSwapFrame', () => {
    let s = run(kevin(), [[0, ev({ type: 'editing' })], [10, ev({ type: 'engine_switched', from: 'claude', to: 'codex', reason: 'usage limit' })]]);
    expect(at(s, 20)).toMatchObject({ clip: 'switch', frame: 0, collar: 'claude' });
    const swap = m.clips.switch!.collarSwapFrame!;
    const sw = m.clips.switch!;
    expect(at(s, 10 + (swap * 1000) / sw.fps! + 5)).toMatchObject({ clip: 'switch', collar: 'codex' });
    s = run(s, [[50, ev({ type: 'done', summary: '' })], [60, ev({ type: 'done', summary: '' })]]);
    expect(s.queued?.clip).toBe('done');
    const switchEnd = 10 + (sw.frames / sw.fps!) * 1000;
    const doneMs = (m.clips.done!.frames / m.clips.done!.fps!) * 1000;
    expect(at(s, switchEnd + 10).clip).toBe('done');
    expect(at(s, switchEnd + doneMs + 10).clip).toBe('sit'); // после done — idle (агент закончил)
  });

  it('фиджеты у разных котов не синхронны; долгий idle → lie_down → lie; событие будит', () => {
    const clipsOf = (agent: string) => Array.from({ length: 60 }, (_, i) => frameAt(createCat(agent, T), T + i * 1000, m).clip).join();
    expect(clipsOf('dev')).not.toBe(clipsOf('life'));
    const s = createCat('dev', T);
    expect(at(s, 120_500).clip).toBe('lie_down');
    expect(at(s, 130_000).clip).toBe('lie');
    expect(at(run(s, [[130_000, ev({ type: 'thinking' })]]), 130_100).clip).toBe('think');
  });

  it('офлайн — лежит приглушённо; reduced motion — статичный кадр, без разовых', () => {
    expect(at(run(kevin(), [[0, { t: 'status', status: 'offline' }]]), 500)).toMatchObject({ clip: 'lie', muted: true });
    const s = run(kevin(), [[0, { t: 'reducedMotion', on: true }], [0, ev({ type: 'running' })], [10, ev({ type: 'engine_switched', from: 'claude', to: 'codex', reason: '' })]]);
    expect(at(s, 777)).toMatchObject({ clip: 'run', frame: 0, collar: 'codex' });
  });

  it('gaze: угол → кадр, гистерезис, радиус, моргание по seed', () => {
    expect(gazeSector(100, 0, null)).toBe('right');
    expect(gazeSector(0, 100, null)).toBe('down');
    expect(gazeSector(5, 5, null)).toBe('up');
    expect(gazeSector(100, 105, 'right')).toBe('right'); // 46° — ещё right из-за гистерезиса
    expect(gazeSector(100, 150, 'right')).toBe('down');
    const s = run(createCat('dev', T), [[0, { t: 'pointer', at: { dx: -200, dy: 0 } }]]);
    const f = at(s, 10);
    expect(f.clip).toBe('gaze');
    expect(['left', 'blink']).toContain(m.clips.gaze!.frameNames![f.frame]);
    expect(at(s, 2000).clip).not.toBe('gaze'); // курсор ушёл 1,5 с назад
    expect(at(run(createCat('dev', T), [[0, { t: 'pointer', at: { dx: 500, dy: 0 } }]]), 10).clip).not.toBe('gaze');
  });

  it('ловля: ready → catch → carry за край → нет → возвращается → done; ошибка загрузки — с файлом → error', () => {
    let s = run(kevin(), [[0, { t: 'dragOver', on: true }]]);
    expect(at(s, 10).clip).toBe('ready');
    s = run(s, [[100, { t: 'drop', dir: 1 }], [200, ev({ type: 'needs_approval', action: 'x' })]]);
    expect(at(s, 150).clip).toBe('wait'); // waiting сильнее ловли
    let c = run(kevin(), [[100, { t: 'drop', dir: 1 }]]);
    const caught = 100 + (m.clips.catch!.frames / m.clips.catch!.fps!) * 1000;
    expect(at(c, 150).clip).toBe('catch');
    expect(at(c, caught + RUN_MS / 2)).toMatchObject({ clip: 'carry', flip: false });
    expect(at(c, caught + RUN_MS / 2).dx).toBeCloseTo(0.6, 1);
    expect(at(c, caught + RUN_MS + 50).hidden).toBe(true);
    c = run(c, [[5000, { t: 'uploadResult', ok: true }]]);
    expect(at(c, 5000 + RUN_MS / 2)).toMatchObject({ clip: 'run', flip: true });
    expect(at(c, 5000 + RUN_MS + 50).clip).toBe('done');
    const bad = run(kevin(), [[100, { t: 'drop', dir: -1 }], [3000, { t: 'uploadResult', ok: false }]]);
    expect(at(bad, 3000 + RUN_MS / 2).clip).toBe('carry');
    expect(at(bad, 3000 + RUN_MS + 50).clip).toBe('error');
    expect(at(run(kevin(), [[0, { t: 'reject' }]]), 50).clip).toBe('error');
  });
});
