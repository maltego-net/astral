// Контракт manifest v2 (шаг 4.2): строгая схема — опечатки в manifest не проходят молча.
// События = ровно AgentEvent['type'] из core: лишнее или пропущенное — ошибка схемы.
import { z } from 'zod';
import { AgentEvent, type AgentEventType } from '@kityz/core';

const Size = z.tuple([z.number().int().positive(), z.number().int().positive()]);
const Rect = z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative(), z.number().int().positive(), z.number().int().positive()]);
const ClipSound = z.strictObject({ frame: z.number().int().nonnegative(), id: z.string(), optional: z.boolean().optional(), once: z.boolean().optional(), loop: z.boolean().optional(), quiet: z.boolean().optional() });

export const Clip = z.strictObject({
  row: z.number().int().nonnegative(),
  frames: z.number().int().positive(),
  /** Нет fps — статичные кадры (gaze): рантайм выбирает кадр сам. */
  fps: z.number().positive().optional(),
  loop: z.boolean().optional(),
  /** Клип после разового: имя клипа или "@state" — текущее вычисленное состояние. */
  next: z.string().optional(),
  collarSwapFrame: z.number().int().nonnegative().optional(),
  frameSize: Size.optional(),
  anchor: Size.optional(),
  sounds: z.array(ClipSound).optional(),
  /** Имена кадров по порядку (gaze: center, left, right, up, down, blink). */
  frameNames: z.array(z.string()).optional(),
  /** Прямоугольник глаз [x, y, w, h] в кадре — проверка, что взгляд меняется. */
  eyes: Rect.optional(),
  /** Прямоугольник морды — для мини-аватаров. */
  face: Rect.optional(),
});
export type Clip = z.infer<typeof Clip>;

const State = z.strictObject({
  loop: z.string().optional(),
  play: z.string().optional(),
  fidgets: z.array(z.string()).optional(),
  fidgetEverySec: z.tuple([z.number().positive(), z.number().positive()]).optional(),
  longIdle: z.strictObject({ afterSec: z.number().positive(), play: z.string() }).optional(),
});

const EVENT_TYPES = AgentEvent.options.map((o) => o.shape.type.value) as AgentEventType[];

export const ManifestV2 = z
  .strictObject({
    version: z.literal(2),
    displaySizes: z.array(z.union([z.literal(32), z.literal(64), z.literal(96)])),
    frameSize: Size,
    anchor: Size,
    collar: z.strictObject({ keyColor: z.string().regex(/^#[0-9a-fA-F]{6}$/) }),
    clips: z.record(z.string(), Clip),
    states: z.record(z.string(), State),
    events: z.strictObject(Object.fromEntries(EVENT_TYPES.map((t) => [t, z.string()])) as Record<AgentEventType, z.ZodString>),
    cats: z.record(z.string(), z.strictObject({ agent: z.string(), sheet: z.string(), special: Clip.extend({ about: z.string() }) })),
    specials: z.strictObject({ common: z.string(), role: z.string() }),
    props: z.record(z.string(), z.strictObject({ sheet: z.string(), frames: z.number().int().positive(), fps: z.number().positive().optional() })),
    sounds: z.array(z.string()),
  })
  .superRefine((m, ctx) => {
    const clip = (name: string, path: (string | number)[]) => {
      if (name !== '@state' && !m.clips[name]) ctx.addIssue({ code: 'custom', path, message: `unknown clip "${name}"` });
    };
    for (const [id, s] of Object.entries(m.states)) {
      if (!s.loop && !s.play) ctx.addIssue({ code: 'custom', path: ['states', id], message: 'state needs loop or play' });
      if (s.loop) clip(s.loop, ['states', id, 'loop']);
      if (s.play) clip(s.play, ['states', id, 'play']);
      for (const f of s.fidgets ?? []) clip(f, ['states', id, 'fidgets']);
      if (s.longIdle) clip(s.longIdle.play, ['states', id, 'longIdle']);
    }
    for (const [id, c] of Object.entries(m.clips)) if (c.next) clip(c.next, ['clips', id, 'next']);
    for (const [ev, st] of Object.entries(m.events)) if (!m.states[st]) ctx.addIssue({ code: 'custom', path: ['events', ev], message: `unknown state "${st}"` });
  });
export type Manifest = z.infer<typeof ManifestV2>;
