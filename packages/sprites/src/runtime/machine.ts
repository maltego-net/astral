// Машина состояний кота (шаг 4.3): чистые функции от времени, без DOM и React — её же используют остров (4.6) и Tauri (4.8).
// reduce(state, input, now) → state;  frameAt(state, now) → что рисовать. Всё, что зависит от времени
// (dwell, разовые клипы, фиджеты, долгий idle, моргание), вычисляется лениво в frameAt — reduce вызывается только на входах.
import type { AgentEvent } from '@kityz/core';
import type { Manifest } from '../contract.ts';

export type Status = 'idle' | 'working' | 'queued' | 'sleeping' | 'offline';
export type Engine = 'claude' | 'codex';
export type Input =
  | { t: 'event'; e: AgentEvent }
  | { t: 'status'; status: Status }
  | { t: 'engine'; engine: Engine | null }
  /** Курсор относительно центра морды кота (CSS px); null — ушёл. UI шлёт только на (pointer: fine) и (hover: hover). */
  | { t: 'pointer'; at: { dx: number; dy: number } | null }
  | { t: 'dragOver'; on: boolean }
  /** Файл принят: кот ловит и убегает к ближайшему краю (dir). */
  | { t: 'drop'; dir: 1 | -1 }
  /** Файл не прошёл проверку (размер, тип). */
  | { t: 'reject' }
  | { t: 'uploadResult'; ok: boolean }
  | { t: 'reducedMotion'; on: boolean }
  /** Праздник (4.5): добыча, ролевая special (лист кота cat) или ночные «зумис». Ждёт, пока кот свободен. */
  | { t: 'celebrate'; clip: 'prey' | 'special' | 'zoomies'; cat: string | null };

export interface Frame {
  clip: string;
  frame: number;
  flip: boolean;
  collar: Engine | null;
  /** Сдвиг по горизонтали в ширинах контейнера (бег за край при ловле файла). */
  dx: number;
  hidden: boolean;
  /** Приглушённое halo: сон, офлайн. */
  muted: boolean;
}

interface Shot {
  clip: string;
  start: number;
  end: number;
  collarFrom?: Engine | null;
  /** Чей лист у special. */
  cat?: string | null;
  /** Reduced motion: один кадр на STILL_MS. */
  still?: boolean;
  /** «Зумис»: бег туда-обратно по карточке. */
  zoom?: boolean;
}
interface Catch {
  phase: 'ready' | 'run';
  dir: 1 | -1;
  /** Когда поймал (run). */
  t0: number;
  /** Когда пришёл итог загрузки; null — ещё грузится. */
  resultAt: number | null;
  ok: boolean;
}
export interface CatState {
  agent: string;
  seed: number;
  status: Status;
  engine: Engine | null;
  /** Постоянное состояние из событий и статуса: idle, thinking, reading, editing, running, waiting, sleeping, offline. */
  work: string;
  workSince: number;
  /** Рабочее состояние, которое ждёт конца dwell (побеждает последнее). */
  pending: string | null;
  shot: Shot | null;
  queued: Omit<Shot, 'start' | 'end'> | null;
  idleSince: number;
  pointer: { dx: number; dy: number; at: number; sector: string } | null;
  catching: Catch | null;
  reduced: boolean;
  /** Праздник, который ждёт, пока кот освободится. */
  party: { clip: 'prey' | 'special' | 'zoomies'; cat: string | null; until: number } | null;
}

/** Рабочее состояние держится не меньше — события чаще не заставляют кота мигать. */
export const MIN_DWELL_MS = 900;
export const GAZE_RADIUS = 320;
/** Курсор ушёл — через столько кот возвращается к idle-клипам. */
const GAZE_HOLD_MS = 1_500;
/** Бег до края и обратно при ловле файла. */
export const RUN_MS = 900;
/** Праздник ждёт свободного кота не дольше. */
export const PARTY_WAIT_MS = 2 * 3_600_000;
export const ZOOMIES_MS = 2_400;
/** Reduced motion: статичный кадр праздника. */
export const STILL_MS = 2_000;
const WORK = new Set(['thinking', 'reading', 'editing', 'running']);
const ONE_SHOT = new Set(['switch', 'error', 'done']);

/** Детерминированный хеш → [0, 1): у каждого кота свои фиджеты и моргание. */
const rnd = (seed: number, n: number) => {
  let x = (seed ^ (n * 0x9e3779b1)) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x45d9f3b) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x45d9f3b) >>> 0;
  return ((x ^ (x >>> 16)) >>> 0) / 2 ** 32;
};
const hash = (s: string) => [...s].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0, 2166136261);

export function createCat(agent: string, now: number): CatState {
  return { agent, seed: hash(agent), status: 'idle', engine: null, work: 'idle', workSince: now, pending: null, shot: null, queued: null, idleSince: now, pointer: null, catching: null, reduced: false, party: null };
}

const defOf = (m: Manifest, clip: string, cat?: string | null) => (clip === 'special' ? (cat ? m.cats[cat]?.special : undefined) : m.clips[clip]);
const clipMs = (m: Manifest, clip: string, cat?: string | null) => {
  const c = defOf(m, clip, cat);
  return c?.fps ? (c.frames / c.fps) * 1000 : 0;
};
const shotMs = (m: Manifest, sh: Omit<Shot, 'start' | 'end'>) => (sh.zoom ? ZOOMIES_MS : sh.still ? STILL_MS : clipMs(m, sh.clip, sh.cat));

/** Применить то, что «созрело» к моменту now: отложенное рабочее состояние, конец разового клипа, конец ловли. */
function settle(s: CatState, now: number, m: Manifest): CatState {
  let r = s;
  if (r.pending && now >= r.workSince + MIN_DWELL_MS) r = { ...r, work: r.pending, workSince: r.workSince + MIN_DWELL_MS, pending: null };
  if (r.shot && now >= r.shot.end) {
    const q = r.queued;
    r = q ? { ...r, shot: { ...q, start: r.shot.end, end: r.shot.end + shotMs(m, q) }, queued: null } : { ...r, shot: null };
    if (r.shot && now >= r.shot.end) r = { ...r, shot: null };
  }
  if (r.catching?.phase === 'run' && r.catching.resultAt !== null && now >= catchTimeline(r.catching, m).end) r = { ...r, catching: null };
  return r;
}

function setWork(s: CatState, state: string, now: number, m: Manifest): CatState {
  if (state === s.work && !s.pending) return s;
  // смена рабочего состояния (и выход из waiting в работу) — не раньше конца dwell; waiting / sleeping / idle — сразу
  if (WORK.has(state) && (WORK.has(s.work) || s.work === 'waiting') && now - s.workSince < MIN_DWELL_MS) return { ...s, pending: state };
  const r = { ...s, work: state, workSince: now, pending: null };
  if (state === 'idle') r.idleSince = now;
  // ждёт меня — разовый клип (кроме ошибки) прерывается на границе кадра, очередь сбрасывается
  if (state === 'waiting' && r.shot && r.shot.clip !== 'error') r.shot = { ...r.shot, end: nextBoundary(r.shot, now, m) }, (r.queued = null);
  return r;
}

/** Ближайшая граница кадра разового клипа — прерывать его можно только там. */
function nextBoundary(shot: Shot, now: number, m: Manifest): number {
  const fm = 1000 / (m.clips[shot.clip]?.fps ?? 1);
  return Math.min(shot.end, shot.start + Math.ceil((now - shot.start) / fm) * fm);
}

function startShot(s: CatState, clip: string, now: number, m: Manifest, extra: Omit<Shot, 'clip' | 'start' | 'end'> = {}): CatState {
  if (s.reduced && !extra.still) return s;
  const shot = { clip, ...extra };
  // идёт разовый — новый ждёт своей очереди; в очереди не больше одного (схлопываются)
  if (s.shot && now < s.shot.end) return { ...s, queued: shot };
  return { ...s, shot: { ...shot, start: now, end: now + shotMs(m, shot) } };
}

/** Праздник начинается, когда кот свободен (idle, не ловит файл); после «готово» — следом за ним. Через 2 часа ожидания — пропадает. */
function party(s: CatState, now: number, m: Manifest): CatState {
  const p = s.party;
  if (!p) return s;
  if (now > p.until) return { ...s, party: null };
  if (s.work !== 'idle' || s.catching) return s;
  const special = p.clip === 'special' && p.cat && m.cats[p.cat]?.special;
  const clip = p.clip === 'zoomies' ? 'run' : special ? 'special' : 'prey';
  return startShot({ ...s, party: null }, clip, now, m, { cat: p.cat, ...(s.reduced && { still: true }), ...(p.clip === 'zoomies' && !s.reduced && { zoom: true }) });
}

export function reduce(state: CatState, input: Input, now: number, m: Manifest): CatState {
  return party(apply(state, input, now, m), now, m);
}

function apply(state: CatState, input: Input, now: number, m: Manifest): CatState {
  let s = settle(state, now, m);
  switch (input.t) {
    case 'event': {
      const e = input.e;
      const target = m.events[e.type];
      if (e.type === 'engine_switched') return { ...startShot(s, 'switch', now, m, { collarFrom: s.engine }), engine: e.to };
      if (ONE_SHOT.has(target)) return setWork(startShot(s, m.states[target]?.play ?? target, now, m), 'idle', now, m);
      return setWork(s, target, now, m);
    }
    case 'status': {
      s = { ...s, status: input.status };
      if (input.status === 'sleeping') return setWork(s, 'sleeping', now, m);
      if (input.status === 'offline') return setWork(s, 'offline', now, m);
      if (input.status === 'working') return s.work === 'idle' || s.work === 'sleeping' || s.work === 'offline' ? setWork(s, 'thinking', now, m) : s;
      return s.work === 'waiting' ? s : setWork(s, 'idle', now, m);
    }
    case 'engine':
      return { ...s, engine: input.engine };
    case 'pointer': {
      if (!input.at || s.reduced) return { ...s, pointer: null };
      return { ...s, pointer: { ...input.at, at: now, sector: gazeSector(input.at.dx, input.at.dy, s.pointer?.sector ?? null) } };
    }
    case 'dragOver':
      if (s.catching?.phase === 'run') return s;
      return { ...s, catching: input.on ? { phase: 'ready', dir: 1, t0: now, resultAt: null, ok: true } : null };
    case 'drop':
      return { ...s, catching: { phase: 'run', dir: input.dir, t0: now, resultAt: null, ok: true } };
    case 'reject':
      return startShot({ ...s, catching: null }, 'error', now, m);
    case 'uploadResult':
      return s.catching?.phase === 'run' && s.catching.resultAt === null ? { ...s, catching: { ...s.catching, resultAt: now, ok: input.ok } } : s;
    case 'reducedMotion':
      return { ...s, reduced: input.on, ...(input.on && { shot: null, queued: null, pointer: null }) };
    case 'celebrate':
      return { ...s, party: { clip: input.clip, cat: input.cat, until: now + PARTY_WAIT_MS } };
  }
}

/** Угол от морды до курсора → кадр gaze; гистерезис 10° на границах секторов, совсем рядом — вверх. */
export function gazeSector(dx: number, dy: number, prev: string | null): string {
  if (Math.hypot(dx, dy) < 24) return 'up';
  const a = (Math.atan2(dy, dx) * 180) / Math.PI; // экранные координаты: y вниз
  const center: Record<string, number> = { right: 0, down: 90, left: 180, up: -90 };
  const dist = (s: string) => Math.abs(((a - center[s]! + 540) % 360) - 180);
  if (prev && center[prev] !== undefined && dist(prev) <= 45 + 10) return prev;
  return Object.keys(center).reduce((best, s) => (dist(s) < dist(best) ? s : best));
}

/** Хронология ловли: поймал → бежит к краю → нет его → возвращается (когда загрузка закончилась) → итоговый клип. */
function catchTimeline(c: Catch, m: Manifest) {
  const caught = c.t0 + clipMs(m, 'catch');
  const gone = caught + RUN_MS;
  const back = Math.max(gone, c.resultAt ?? Infinity);
  const home = back + RUN_MS;
  return { caught, gone, back, home, end: home + clipMs(m, c.ok ? 'done' : 'error') };
}

const loopFrame = (m: Manifest, clip: string, since: number, now: number, reduced: boolean) => {
  const c = m.clips[clip];
  if (!c?.fps || reduced) return 0;
  return Math.floor(((now - since) * c.fps) / 1000) % c.frames;
};
const shotFrame = (m: Manifest, clip: string, start: number, now: number, cat?: string | null) => {
  const c = defOf(m, clip, cat);
  if (!c) return 0;
  return Math.min(c.frames - 1, Math.floor(((now - start) * (c.fps ?? 1)) / 1000));
};

export function frameAt(state: CatState, now: number, m: Manifest): Frame {
  const s = settle(state, now, m);
  const base: Frame = { clip: 'sit', frame: 0, flip: false, collar: s.engine, dx: 0, hidden: false, muted: false };
  const loop = (clip: string, since: number, extra: Partial<Frame> = {}): Frame => ({ ...base, clip, frame: loopFrame(m, clip, since, now, s.reduced), ...extra });
  const shot = (sh: Shot): Frame => {
    if (sh.still) return { ...base, clip: sh.clip, frame: Math.floor((defOf(m, sh.clip, sh.cat)?.frames ?? 1) / 2) };
    if (sh.zoom) {
      // два круга туда-обратно, бег вдвое быстрее; кот смотрит, куда бежит
      const ph = (2 * Math.PI * 2 * (now - sh.start)) / ZOOMIES_MS;
      const c = m.clips[sh.clip];
      return { ...base, clip: sh.clip, frame: Math.floor(((now - sh.start) * 2 * (c?.fps ?? 8)) / 1000) % (c?.frames ?? 1), dx: 0.3 * Math.sin(ph), flip: Math.cos(ph) < 0 };
    }
    const frame = shotFrame(m, sh.clip, sh.start, now, sh.cat);
    const swap = m.clips[sh.clip]?.collarSwapFrame;
    return { ...base, clip: sh.clip, frame, collar: swap !== undefined && frame < swap && sh.collarFrom !== undefined ? sh.collarFrom : s.engine };
  };

  // 1. ждёт меня (кроме доигрывающей ошибки)
  if (s.work === 'waiting' && s.shot?.clip !== 'error') return loop('wait', s.workSince);
  // 2. ошибка
  if (s.shot?.clip === 'error') return shot(s.shot);
  // 3. сон и офлайн
  if (s.work === 'sleeping') return loop('sleep', s.workSince, { muted: true });
  if (s.work === 'offline') return loop('lie', s.workSince, { muted: true });
  // 4. интерактив: файл над котом, ловля
  if (s.catching?.phase === 'ready') return loop('ready', s.catching.t0);
  if (s.catching?.phase === 'run') {
    const c = s.catching;
    if (s.reduced) return now < (c.resultAt ?? Infinity) ? { ...base, muted: true } : { ...base, clip: c.ok ? 'done' : 'error', frame: 0 };
    const t = catchTimeline(c, m);
    if (now < t.caught) return { ...base, clip: 'catch', frame: shotFrame(m, 'catch', c.t0, now) };
    if (now < t.gone) return loop('carry', t.caught, { dx: (c.dir * 1.2 * (now - t.caught)) / RUN_MS, flip: c.dir < 0 });
    if (now < t.back) return { ...base, hidden: true };
    // возвращается с другой стороны: с файлом (ошибка) или без
    if (now < t.home) return loop(c.ok ? 'run' : 'carry', t.back, { dx: -c.dir * 1.2 * (1 - (now - t.back) / RUN_MS), flip: c.dir > 0 });
    return { ...base, clip: c.ok ? 'done' : 'error', frame: shotFrame(m, c.ok ? 'done' : 'error', t.home, now) };
  }
  // 5–6. разовые: смена движка, готово
  if (s.shot) return shot(s.shot);
  // 7. работа
  if (s.work !== 'idle') return loop(m.states[s.work]?.loop ?? 'sit', s.workSince);
  // 8. idle: взгляд за курсором, долгий idle, фиджеты
  if (s.pointer && !s.reduced && now - s.pointer.at < GAZE_HOLD_MS && Math.hypot(s.pointer.dx, s.pointer.dy) <= GAZE_RADIUS) {
    const names = m.clips.gaze?.frameNames ?? [];
    const period = 3_000 + rnd(s.seed, 7) * 4_000; // моргание раз в 3–7 с, свой ритм у каждого кота
    const blink = (now + s.seed) % period < 120;
    return { ...base, clip: 'gaze', frame: Math.max(0, names.indexOf(blink ? 'blink' : s.pointer.sector)) };
  }
  const idle = m.states.idle;
  const elapsed = now - s.idleSince;
  if (!s.reduced && idle?.longIdle && elapsed >= idle.longIdle.afterSec * 1000) {
    const t = s.idleSince + idle.longIdle.afterSec * 1000;
    const down = idle.longIdle.play;
    if (now < t + clipMs(m, down)) return { ...base, clip: down, frame: shotFrame(m, down, t, now) };
    return loop(m.clips[down]?.next ?? 'lie', t + clipMs(m, down));
  }
  if (!s.reduced && idle?.fidgets?.length && idle.fidgetEverySec) {
    const [lo, hi] = idle.fidgetEverySec;
    let t = s.idleSince;
    for (let k = 0; k < 50; k++) {
      t += (lo + rnd(s.seed, k) * (hi - lo)) * 1000;
      if (t > now) break;
      const clip = idle.fidgets[Math.floor(rnd(s.seed, k + 1000) * idle.fidgets.length)]!;
      if (now < t + clipMs(m, clip)) return { ...base, clip, frame: shotFrame(m, clip, t, now) };
    }
  }
  return loop(idle?.loop ?? 'sit', s.idleSince);
}
