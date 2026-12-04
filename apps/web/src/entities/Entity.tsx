// <Entity> — агент как живая капля в своём оттенке (--tint по data-agent, tokens.css). У каждого свой силуэт, вещь
// и привычка (Lead — флажок, Dev — наушники, Design — берет, Security — шлем, Life — росток, Legal — очки, Money —
// козырёк и монета). Форма считается один раз на агента, движение — CSS по data-pose: свободен дышит и моргает,
// работает — пружинит, ждёт тебя — тянется и смотрит, готово — прыгает, ошибка — трясётся, лимит — растекается.
import { useEffect, useId, useRef, type CSSProperties, type ReactElement } from 'react';
import { getCat } from '../cats/catStore.ts';
import { subscribe } from '../cats/clock.ts';
import { agentId } from './agents.ts';

export type EntityState = 'idle' | 'thinking' | 'working' | 'streaming' | 'success' | 'error' | 'waiting';
type Pose = 'idle' | 'working' | 'waiting' | 'done' | 'error' | 'asleep';
type Item = 'flag' | 'phones' | 'beret' | 'helmet' | 'sprout' | 'glasses' | 'coin' | 'cap';

interface Genes {
  w: number;
  h: number;
  /** острая макушка (капля) */
  top?: number;
  /** квадратность: показатель суперэллипса */
  sq?: number;
  /** груша: насколько низ шире верха */
  pear?: number;
  item: Item;
}
const GENES: Record<string, Genes> = {
  lead: { w: 0.92, h: 1.1, item: 'flag' },
  dev: { w: 1.16, h: 0.88, item: 'phones' },
  design: { w: 0.96, h: 1.04, top: 0.38, item: 'beret' },
  sec: { w: 1.04, h: 0.98, sq: 3.4, item: 'helmet' },
  life: { w: 1, h: 1, item: 'sprout' },
  legal: { w: 1, h: 1.02, pear: 0.2, item: 'glasses' },
  acc: { w: 1.06, h: 0.96, item: 'coin' },
  tutor: { w: 0.98, h: 1.06, top: 0.3, item: 'cap' },
};
const KINDS = Object.keys(GENES);
const sum = (s: string) => [...s].reduce((n, c) => n + c.charCodeAt(0), 0);
const n1 = (v: number) => Math.round(v * 10) / 10;

/** Контур: суперэллипс, острая макушка или груша, мягкое плоское дно (y = 0 — земля, x = 0 — середина). */
function outline(g: Genes, amp: number, phase: number): [number, number][] {
  const N = 16;
  const R = 50;
  const pts: [number, number][] = [];
  for (let i = 0; i < N; i++) {
    const th = -Math.PI / 2 + (i / N) * Math.PI * 2;
    const c = Math.cos(th);
    const s = Math.sin(th);
    const e = g.sq ?? 2;
    let r = R * Math.pow(Math.pow(Math.abs(c), e) + Math.pow(Math.abs(s), e), -1 / e);
    if (g.top && s < 0) r *= 1 + g.top * Math.pow(-s, 7);
    r += amp * (Math.sin(phase + i * 1.7) + 0.6 * Math.sin(phase * 1.9 + i * 2.9));
    pts.push([c * r * g.w * (1 + (g.pear ?? 0) * Math.max(0, s)), s * r * g.h]);
  }
  const bottom = Math.max(...pts.map((p) => p[1]));
  return pts.map(([x, y]) => [x, Math.min(0, y - bottom + 6)]);
}
/** Замкнутая гладкая кривая через точки (Catmull-Rom → кубические Безье). */
function smooth(pts: [number, number][]): string {
  const n = pts.length;
  const P = (i: number) => pts[(i + n) % n]!;
  let d = `M${n1(P(0)[0])} ${n1(P(0)[1])}`;
  for (let i = 0; i < n; i++) {
    const [p0, p1, p2, p3] = [P(i - 1), P(i), P(i + 1), P(i + 2)];
    d += ` C${n1(p1[0] + (p2[0] - p0[0]) / 6)} ${n1(p1[1] + (p2[1] - p0[1]) / 6)} ${n1(p2[0] - (p3[0] - p1[0]) / 6)} ${n1(p2[1] - (p3[1] - p1[1]) / 6)} ${n1(p2[0])} ${n1(p2[1])}`;
  }
  return `${d}Z`;
}

interface Geo {
  g: Genes;
  body: string;
  /** кадры «дыхания» контура для SMIL; только на крупных размерах */
  wobble: string;
  minX: number;
  maxX: number;
  minY: number;
  W: number;
  H: number;
  cx: number;
  eyeY: number;
  ex: number;
  er: number;
  tx: number;
  ty: number;
}
const geos = new Map<string, Geo>();
function geo(id: string): Geo {
  let G = geos.get(id);
  if (G) return G;
  // новый агент — стабильная капля по id
  const g = GENES[id] ?? GENES[KINDS[sum(id) % KINDS.length]!]!;
  const pts = outline(g, 0, 0);
  const xs = pts.map((p) => p[0]);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...pts.map((p) => p[1]));
  const W = maxX - minX;
  const H = -minY;
  const body = smooth(pts);
  G = {
    g, body, minX, maxX, minY, W, H, cx: (minX + maxX) / 2, tx: pts[0]![0], ty: pts[0]![1],
    wobble: [body, smooth(outline(g, 1.6, 1)), smooth(outline(g, 1.6, 3)), smooth(outline(g, 1.6, 5)), body].join(';'),
    eyeY: minY + H * (g.top ? 0.5 : 0.42),
    ex: W * 0.19,
    er: Math.max(4.6, Math.min(W, H) * 0.1),
  };
  geos.set(id, G);
  return G;
}

const INK = 'var(--b-ink)';
const stroke = (w: number) => ({ fill: 'none', stroke: INK, strokeWidth: w, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const });

/** Лицо — только глаза, как на иконке: тёмные овалы с бликом. Поза меняет форму глаз (сон, радость, ошибка),
 *  остальное делает тело. Все варианты сразу, видимый выбирает CSS по data-pose (data-show — в каких позах). */
function face(G: Geo): ReactElement {
  const { cx, eyeY: y, ex, er } = G;
  const both = (f: (x: number, s: 1 | -1) => ReactElement) => [f(cx - ex, -1), f(cx + ex, 1)];
  return (
    <g className="bl-face">
      <g className="bl-eyes" data-show="idle working waiting">
        <g className="bl-look">
          {both((x) => (
            <g key={x}>
              <ellipse cx={x} cy={y} rx={er * 0.82} ry={er * 1.12} fill={INK} />
              <circle className="bl-eglint" cx={x - er * 0.27} cy={y - er * 0.48} r={er * 0.29} fill="var(--b-eye)" />
            </g>
          ))}
        </g>
      </g>
      <g data-show="asleep" {...stroke(2.4)}>{both((x) => <path key={x} d={`M${x - er} ${y} q${er} ${er * 0.9} ${er * 2} 0`} />)}</g>
      <g data-show="done" {...stroke(2.6)}>{both((x) => <path key={x} d={`M${x - er} ${y + 2} q${er} ${-er * 1.7} ${er * 2} 0`} />)}</g>
      <g data-show="error" {...stroke(2.6)}>{both((x, s) => <path key={x} d={`M${x - s * er} ${y - er * 0.8} l${s * er * 1.4} ${er * 0.8} l${-s * er * 1.4} ${er * 0.8}`} />)}</g>
    </g>
  );
}

/** Вещь агента: статичная форма, движение — CSS (флажок, росток, огонёк, монета). */
function item(G: Geo, clip: string): ReactElement | null {
  const { g, minX, maxX, minY, W, H, cx, eyeY, ex, er, tx, ty } = G;
  const deep = 'var(--c-deep)';
  switch (g.item) {
    case 'flag':
      return (
        <g>
          <path d={`M${tx} ${ty + 2} V${ty - 24}`} stroke={deep} strokeWidth={2.6} strokeLinecap="round" />
          <circle cx={tx} cy={ty - 25} r={2.4} fill={deep} />
          <path className="bl-flag" d={`M${tx + 1} ${ty - 23} Q${tx + 9} ${ty - 26} ${tx + 19} ${ty - 21} Q${tx + 10} ${ty - 16} ${tx + 1} ${ty - 13}Z`} fill="var(--c-hi)" stroke={deep} strokeWidth={1.2} />
        </g>
      );
    case 'phones':
      return (
        <g fill={deep}>
          <path d={`M${minX + 5} ${eyeY - er * 0.2} C${minX + 2} ${minY - 20} ${maxX - 2} ${minY - 20} ${maxX - 5} ${eyeY - er * 0.2}`} fill="none" stroke={deep} strokeWidth={5} strokeLinecap="round" />
          <rect x={minX - 5} y={eyeY - er * 1.6} width={12} height={er * 3.1} rx={5} />
          <rect x={maxX - 7} y={eyeY - er * 1.6} width={12} height={er * 3.1} rx={5} />
          <rect x={minX - 2} y={eyeY - er * 0.9} width={3} height={er * 1.8} rx={1.5} fill="var(--c-hi)" />
          <rect x={maxX - 1} y={eyeY - er * 0.9} width={3} height={er * 1.8} rx={1.5} fill="var(--c-hi)" />
        </g>
      );
    case 'beret':
      return (
        <g transform={`rotate(-14 ${tx} ${minY + 3})`}>
          <ellipse cx={tx - 4} cy={minY + 5} rx={W * 0.33} ry={9.5} fill="var(--c-dark)" />
          <ellipse cx={tx - 4} cy={minY + 8} rx={W * 0.3} ry={3.2} fill={deep} />
          <circle cx={tx - 2} cy={minY - 4} r={3} fill="var(--c-dark)" />
        </g>
      );
    case 'helmet':
      return (
        <g>
          <g clipPath={`url(#${clip})`}>
            <rect x={minX - 6} y={minY - 6} width={W + 12} height={H * 0.3 + 6} fill="var(--c-dark)" />
            <rect x={minX - 6} y={minY + H * 0.3 - 2.5} width={W + 12} height={3} fill="var(--c-hi)" opacity={0.7} />
          </g>
          <rect x={tx - 2} y={minY - 10} width={4} height={10} rx={2} fill={deep} />
          <circle className="bl-light" cx={tx} cy={minY - 12} r={4} />
          <path d={`M${cx} ${-H * 0.3} l9 3.5 v5 c0 6 -4 9.5 -9 11.5 c-5 -2 -9 -5.5 -9 -11.5 v-5z`} fill="var(--c-dark)" opacity={0.85} />
        </g>
      );
    case 'sprout':
      return (
        <g className="bl-sprout" fill="var(--leaf)">
          <path d={`M${tx} ${ty + 1} Q${tx} ${ty - 10} ${tx} ${ty - 19}`} fill="none" stroke="var(--leaf)" strokeWidth={3} strokeLinecap="round" />
          <ellipse cx={tx - 7} cy={ty - 21} rx={8} ry={4.2} transform={`rotate(-28 ${tx - 7} ${ty - 21})`} />
          <ellipse cx={tx + 7} cy={ty - 24} rx={8.5} ry={4.4} transform={`rotate(30 ${tx + 7} ${ty - 24})`} />
        </g>
      );
    case 'glasses':
      return (
        <g>
          <g className="bl-glasses" data-show="idle working waiting" fill="none" stroke="var(--c-deep)" strokeWidth={2.2}>
            <circle cx={cx - ex} cy={eyeY} r={er * 1.5} />
            <circle cx={cx + ex} cy={eyeY} r={er * 1.5} />
            <path d={`M${cx - ex + er * 1.5} ${eyeY - 1} q${ex - er * 1.5} -3 ${(ex - er * 1.5) * 2} 0`} />
          </g>
          <g transform={`translate(${cx} ${-H * 0.14})`}>
            <path d="M0 0 l-11 -6 v12z M0 0 l11 -6 v12z" fill="var(--c-dark)" />
            <circle r={2.8} fill={deep} />
          </g>
        </g>
      );
    case 'cap': {
      // шапочка выпускника: доска-ромб, донышко по макушке, кисточка качается (CSS .bl-tassel)
      const y = minY + 2;
      const w = W * 0.42;
      return (
        <g transform={`rotate(-8 ${tx} ${y})`}>
          <path d={`M${tx - w * 0.62} ${y + 1} Q${tx} ${y + 9} ${tx + w * 0.62} ${y + 1} V${y + 8} Q${tx} ${y + 15} ${tx - w * 0.62} ${y + 8}Z`} fill="var(--c-dark)" />
          <path d={`M${tx - w} ${y} L${tx} ${y - 7} L${tx + w} ${y} L${tx} ${y + 7}Z`} fill="var(--c-dark)" stroke={deep} strokeWidth={1.2} strokeLinejoin="round" />
          <path d={`M${tx - w * 0.7} ${y - 1.5} L${tx} ${y - 6}`} stroke="var(--c-hi)" strokeOpacity={0.55} strokeWidth={1.4} strokeLinecap="round" />
          <circle cx={tx} cy={y} r={2} fill="var(--gold)" />
          <g className="bl-tassel" style={{ transformOrigin: `${tx}px ${y}px` }}>
            <path d={`M${tx} ${y} L${tx + w * 0.78} ${y + 2} V${y + 13}`} fill="none" stroke="var(--gold)" strokeWidth={1.6} strokeLinecap="round" />
            <rect x={tx + w * 0.78 - 2} y={y + 12} width={4} height={6} rx={1.5} fill="var(--gold)" />
          </g>
        </g>
      );
    }
    case 'coin': {
      const band = eyeY - er * 2.2;
      const hx = maxX - 1;
      const hy = -H * 0.3;
      const cr = Math.max(8, W * 0.1);
      const coin = (
        <>
          <circle r={cr} fill="var(--gold)" stroke={deep} strokeWidth={1.6} />
          <circle r={cr * 0.7} fill="none" stroke={deep} strokeOpacity={0.45} strokeWidth={1.1} />
        </>
      );
      return (
        <g>
          <path d={`M${cx - W * 0.46} ${band + 4} Q${cx} ${band - er * 1.5} ${cx + W * 0.46} ${band + 4}`} fill="none" stroke={deep} strokeWidth={3} strokeLinecap="round" />
          <path d={`M${cx - W * 0.33} ${band + 1} Q${cx} ${band - er * 1.3} ${cx + W * 0.33} ${band + 1} L${cx + W * 0.43} ${band + er * 1.45} Q${cx} ${band + er * 0.25} ${cx - W * 0.43} ${band + er * 1.45}Z`} fill="var(--leaf)" fillOpacity={0.55} stroke="var(--leaf)" strokeWidth={1.4} />
          <g data-show="idle working waiting done error">
            <ellipse cx={hx + 4} cy={hy} rx={7.5} ry={6} fill="var(--c)" />
            <ellipse cx={hx + 5} cy={hy + 1.5} rx={5.5} ry={3.4} fill="#000" opacity={0.14} />
            <g transform={`translate(${hx + 6} ${hy - cr - 3})`}>
              <g className="bl-coin">
                {coin}
                <text y={cr * 0.42} textAnchor="middle" fontSize={cr * 1.15} fontWeight={700} fill={deep}>
                  €
                </text>
              </g>
            </g>
          </g>
          <g data-show="asleep" transform={`translate(${maxX + cr + 6} ${-cr * 0.55}) scale(1 0.55)`}>
            {coin}
          </g>
        </g>
      );
    }
  }
}

/** Вокруг: три точки за работой, вопрос и кольцо, когда ждёт, буквы z на лимите, конфетти, когда готово. */
function fx(G: Geo): ReactElement {
  const { maxX, minY, W, cx } = G;
  return (
    <g className="bl-fx">
      <g data-show="working">
        {[0, 1, 2].map((i) => (
          <circle key={i} className="bl-dot" cx={maxX + 6 + i * 8} cy={minY + 6} r={3} style={{ animationDelay: `${i * 0.15}s` }} />
        ))}
      </g>
      <g data-show="waiting" transform={`translate(${maxX - 4} ${minY - 24})`}>
        <g className="bl-bubble">
          <rect x={0} y={-12} width={28} height={24} rx={11} />
          <path d="M5 10 l-5 7 l11 -5z" />
          <text x={14} y={6} textAnchor="middle" fontSize={16} fontWeight={700}>
            ?
          </text>
        </g>
      </g>
      <g data-show="asleep">
        {[0, 1, 2].map((i) => (
          <text key={i} className="bl-z" x={maxX - 2} y={minY + 4} fontSize={11} fontWeight={700} style={{ animationDelay: `${i * 0.85}s` }}>
            z
          </text>
        ))}
      </g>
      <g data-show="done">
        {Array.from({ length: 9 }, (_, i) => {
          const a = -Math.PI / 2 + (i - 4) * 0.32;
          const v = 46 + (i % 3) * 10;
          return <rect key={i} className={`bl-conf c${i % 3}`} x={cx} y={minY} width={5} height={3} rx={1} style={{ '--dx': `${n1(Math.cos(a) * v)}px`, '--dy': `${n1(Math.sin(a) * v + 40)}px`, '--r': `${200 + i * 40}deg` } as CSSProperties} />;
        })}
      </g>
      <ellipse className="bl-ring" data-show="waiting" cx={0} cy={3} rx={W * 0.55} ry={7} />
    </g>
  );
}

const still = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const POSE: Record<EntityState, Pose> = { idle: 'idle', thinking: 'working', working: 'working', streaming: 'working', waiting: 'waiting', success: 'done', error: 'error' };

export interface EntityView {
  state: EntityState;
  /** Сон на лимите или офлайн: капля растекается и спит. */
  dim: boolean;
}

/** Состояние кота → состояние агента. Разовые done / error / switch — пока идёт их клип. */
export function entityView(agent: string, now = Date.now()): EntityView {
  const c = getCat(agent);
  const shot = c.shot && now < c.shot.end ? c.shot : null;
  if (shot?.clip === 'error') return { state: 'error', dim: false };
  if (shot?.clip === 'done') return { state: 'success', dim: false };
  if (shot?.clip === 'switch') return { state: 'working', dim: false };
  switch (c.work) {
    case 'thinking':
      return { state: 'thinking', dim: false };
    case 'reading':
    case 'running':
      return { state: 'working', dim: false };
    case 'editing':
      return { state: 'streaming', dim: false };
    case 'waiting':
      return { state: 'waiting', dim: false };
    case 'sleeping':
    case 'offline':
      return { state: 'idle', dim: true };
    default:
      return { state: 'idle', dim: false };
  }
}

/** Капля — квадрат `size` CSS px. Без `state` следит за агентом сама (проверка раз в 300 мс — только атрибуты). */
export function Entity({ agent, size = 64, state, dim = false, className = '' }: { agent: string; size?: number; state?: EntityState; dim?: boolean; className?: string }) {
  const ref = useRef<SVGSVGElement>(null);
  const id = agentId(agent);
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const G = geo(id);
  useEffect(() => {
    if (state) return;
    const el = ref.current!;
    return subscribe((now) => {
      const v = entityView(agent, now);
      const pose = v.dim ? 'asleep' : POSE[v.state];
      if (el.dataset.pose !== pose) el.dataset.pose = pose;
      return now + 300;
    });
  }, [agent, state]);
  const small = size < 36;
  const live = size >= 56 && !still();
  return (
    <svg
      ref={ref}
      className={`entity critter blob ${className}`}
      data-agent={id}
      data-pose={dim ? 'asleep' : POSE[state ?? 'idle']}
      data-size={small ? 's' : undefined}
      viewBox="-77 -146 154 154"
      style={{ width: size, height: size, '--d': `${(sum(id) % 30) / 10}s` } as CSSProperties}
      aria-hidden="true"
    >
      <defs>
        <radialGradient id={`${uid}g`} cx="34%" cy="26%" r="80%">
          <stop offset="0" style={{ stopColor: 'var(--c-hi)' }} />
          <stop offset="0.55" style={{ stopColor: 'var(--c)' }} />
          <stop offset="1" style={{ stopColor: 'var(--c-lo)' }} />
        </radialGradient>
        {/* низ уходит в тень; кромка снизу справа — отражённый свет */}
        <linearGradient id={`${uid}s`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0.55" stopColor="#000" stopOpacity={0} />
          <stop offset="1" stopColor="#000" stopOpacity={0.2} />
        </linearGradient>
        <linearGradient id={`${uid}r`} x1="0.2" y1="0.2" x2="0.9" y2="0.9">
          <stop offset="0.5" style={{ stopColor: 'var(--c-hi)', stopOpacity: 0 }} />
          <stop offset="1" style={{ stopColor: 'var(--c-hi)', stopOpacity: 0.75 }} />
        </linearGradient>
        <clipPath id={`${uid}c`}>
          <path d={G.body} />
        </clipPath>
      </defs>
      <ellipse className="bl-shadow" cx={0} cy={3} rx={G.W * 0.46} ry={5} />
      <g className="bl-pose">
        <g className="bl-move">
          <path d={G.body} fill={`url(#${uid}g)`}>
            {live && <animate attributeName="d" dur="5s" repeatCount="indefinite" values={G.wobble} />}
          </path>
          <path d={G.body} fill={`url(#${uid}s)`}>
            {live && <animate attributeName="d" dur="5s" repeatCount="indefinite" values={G.wobble} />}
          </path>
          <g clipPath={`url(#${uid}c)`}>
            <path className="bl-rim" d={G.body} fill="none" stroke={`url(#${uid}r)`} strokeWidth={5} />
            <ellipse cx={G.cx - G.W * 0.2} cy={G.minY + G.H * 0.2} rx={G.W * 0.17} ry={G.H * 0.1} fill="#fff" opacity={0.3} transform={`rotate(-28 ${G.cx - G.W * 0.2} ${G.minY + G.H * 0.2})`} />
            <g className="bl-glint" fill="#fff">
              <ellipse cx={G.cx - G.W * 0.27} cy={G.minY + G.H * 0.16} rx={G.W * 0.06} ry={G.H * 0.032} opacity={0.9} transform={`rotate(-34 ${G.cx - G.W * 0.27} ${G.minY + G.H * 0.16})`} />
              <circle cx={G.cx - G.W * 0.16} cy={G.minY + G.H * 0.1} r={G.W * 0.018} opacity={0.85} />
            </g>
          </g>
          {face(G)}
          {item(G, `${uid}c`)}
        </g>
      </g>
      {!small && fx(G)}
    </svg>
  );
}
