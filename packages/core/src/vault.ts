// Vault (5.1): чистые правила — нормализация пути, зоны по схеме моего vault, права агента на зону, формат строки лога.
// Файловая система — в оркестраторе (vault/store.ts); здесь ничего не читается с диска.
import { z } from 'zod';

const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;
// управляющие символы, NUL и bidi-overrides (U+202A–U+202E, U+2066–U+2069, U+200E/F, U+061C)
const BAD_CHARS = /[\u0000-\u001f\u007f‎‏؜‪-‮⁦-⁩]/;

/**
 * Относительный путь внутри vault: `\` → `/`, NFC, без `.`/`..` (и после %-декодирования), без ведущего `/`, дисков, UNC, `~`,
 * без управляющих символов и bidi, сегмент не кончается точкой или пробелом, без зарезервированных имён Windows, ≤ 240.
 */
export function normalizeVaultPath(input: string): string | Error {
  if (typeof input !== 'string' || !input) return new Error('empty path');
  let s = input.replace(/\\/g, '/').normalize('NFC');
  let decoded = s;
  try {
    decoded = decodeURIComponent(s);
  } catch {}
  if (decoded !== s && /(^|\/)\.\.?(\/|$)/.test(decoded.replace(/\\/g, '/'))) return new Error('path must not contain . or .. segments');
  if (BAD_CHARS.test(s) || BAD_CHARS.test(decoded)) return new Error('path contains control or bidi characters');
  if (s.startsWith('/') || /^[a-z]:/i.test(s) || s.startsWith('~')) return new Error('path must be relative to the vault');
  s = s.replace(/\/+$/, '');
  if (s.length > 240) return new Error('path is longer than 240 characters');
  const segs = s.split('/');
  for (const seg of segs) {
    if (!seg) return new Error('path has an empty segment');
    if (seg === '.' || seg === '..') return new Error('path must not contain . or .. segments');
    if (/[. ]$/.test(seg)) return new Error('a path segment must not end with a dot or a space');
    if (RESERVED.test(seg)) return new Error(`"${seg}" is a reserved name on Windows`);
    if (/[<>:"|?*]/.test(seg)) return new Error('path contains characters Windows does not allow');
  }
  return segs.join('/');
}

// ---------------- зоны ----------------

export const ZoneFlag = z.enum(['append_only', 'private', 'executable', 'hidden']);
export type ZoneFlag = z.infer<typeof ZoneFlag>;
export const ZonesConfig = z.strictObject({
  zones: z.array(z.strictObject({ name: z.string().regex(/^[a-z_]+$/), paths: z.array(z.string().min(1)).min(1), flags: z.array(ZoneFlag).default([]) })).min(1),
});
export type ZonesConfig = z.infer<typeof ZonesConfig>;

/**
 * Жёсткие зоны — в коде, не в YAML: правка конфига не сделает Health читаемым. Путь, подходящий под жёсткий шаблон,
 * получает эту зону раньше любых зон из конфига.
 */
export const HARD_ZONES: { name: string; paths: string[]; flags: ZoneFlag[] }[] = [
  { name: 'hidden', paths: ['.obsidian/**', '.git/**', '.trash/**', 'graphify-out/**'], flags: ['hidden'] },
  // private = Health/People: агентам только чтение (решение владельца 2026-11-04), в память и команде не копируется.
  { name: 'health', paths: ['Health/**'], flags: ['private'] },
  { name: 'people', paths: ['People/**'], flags: ['private'] },
  { name: 'templates', paths: ['_System/Templates/**'], flags: ['executable'] },
  { name: 'system', paths: ['_System/**', 'CLAUDE.md', 'AGENTS.md', 'Home.md', 'START HERE.md'], flags: ['executable'] },
];
/** На эти зоны агенту нельзя объявить никаких прав. */
export const FORBIDDEN_FOR_AGENTS = new Set(['hidden', 'templates', 'system', 'other']);
/** На эти зоны — только read: write/propose в персоне не загрузится. */
export const READ_ONLY_FOR_AGENTS = new Set(['health', 'people']);

export interface ZoneHit {
  zone: string;
  flags: ZoneFlag[];
  /** agent_home: чья папка (`AI/Agents/{agent}/…`). */
  owner?: string;
}

const esc = (s: string) => s.replace(/[.+^$()|[\]\\]/g, '\\$&');
/** `Inbox/**` → сама папка и всё внутри; `*` — в пределах сегмента; `{agent}` — один сегмент (владелец). Без учёта регистра. */
function globRe(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    if (glob.startsWith('/**', i) && i + 3 === glob.length) {
      re += '(?:/.*)?';
      i += 2;
    } else if (glob.startsWith('**', i)) {
      re += '.*';
      i += 1;
    } else if (glob.startsWith('{agent}', i)) {
      re += '([^/]+)';
      i += 6;
    } else if (glob[i] === '*') re += '[^/]*';
    else re += esc(glob[i]!);
  }
  return new RegExp(`^${re}$`, 'i');
}
const literal = (glob: string) => glob.replace(/\*+|\{agent\}/g, '').length;

export interface Zones {
  zoneOf(path: string): ZoneHit;
  names: string[];
  /** Шаблоны зоны (для списков папок агента). */
  paths(name: string): string[];
}

/** Зоны из конфига + жёсткие. Пересечение: жёсткая зона, иначе более конкретный шаблон (больше буквальных символов). */
export function buildZones(cfg: ZonesConfig): Zones {
  const compile = (list: { name: string; paths: string[]; flags: ZoneFlag[] }[]) =>
    list.flatMap((zn) => zn.paths.map((p) => ({ name: zn.name, flags: zn.flags, re: globRe(p), weight: literal(p) }))).sort((a, b) => b.weight - a.weight);
  const hard = compile(HARD_ZONES);
  const soft = compile(cfg.zones.filter((zn) => !HARD_ZONES.some((h) => h.name === zn.name)));
  return {
    names: [...new Set([...cfg.zones.map((zn) => zn.name), ...HARD_ZONES.map((h) => h.name), 'other'])],
    paths: (name) => (HARD_ZONES.find((h) => h.name === name) ?? cfg.zones.find((zn) => zn.name === name))?.paths ?? [],
    zoneOf(path: string): ZoneHit {
      for (const z of [...hard, ...soft]) {
        const m = z.re.exec(path);
        if (m) return { zone: z.name, flags: z.flags, ...(m[1] && { owner: m[1].toLowerCase() }) };
      }
      return { zone: 'other', flags: [] };
    },
  };
}

// ---------------- права агента ----------------

/** Блок `vault:` в persona.yaml. append — `logs:Money Log` (дописывание строки в конкретный лог). */
export const VaultPolicy = z.strictObject({
  read: z.array(z.string()).default([]),
  write: z.array(z.string()).default([]),
  append: z.array(z.string().regex(/^logs:[^/\\]{1,60}$/, 'append looks like "logs:Money Log"')).default([]),
  propose: z.array(z.string()).default([]),
});
export type VaultPolicy = z.infer<typeof VaultPolicy>;
export type VaultOp = 'read' | 'write' | 'append' | 'propose';

/** Ошибка, если персона объявляет право на запрещённую или неизвестную зону. */
export function checkPolicy(p: VaultPolicy, zones: Zones): string | null {
  for (const op of ['read', 'write', 'propose'] as const)
    for (const zn of p[op]) {
      if (FORBIDDEN_FOR_AGENTS.has(zn)) return `vault.${op}: zone "${zn}" is never available to agents`;
      if (op !== 'read' && READ_ONLY_FOR_AGENTS.has(zn)) return `vault.${op}: zone "${zn}" is read-only for agents`;
      if (!zones.names.includes(zn)) return `vault.${op}: unknown zone "${zn}"`;
    }
  for (const a of p.append) if (/^logs:agent log$/i.test(a)) return 'vault.append: the Agent Log is written by the system only';
  return null;
}

/** Агентский лог, куда никто, кроме системы, не пишет. */
export const AGENT_LOG = 'AI/Logs/Agent Log.md';
const base = (path: string) => path.split('/').pop()!.replace(/\.md$/i, '');

/** Можно ли агенту операцию над путём; строка — причина отказа (агенту понятная). Чтение — read ∪ write ∪ propose. */
export function agentCan(p: VaultPolicy | undefined, agent: string, hit: ZoneHit, op: VaultOp, path: string): true | string {
  if (!p) return 'you have no access to the vault';
  if (hit.flags.includes('hidden') || (hit.flags.includes('private') && op !== 'read') || hit.zone === 'other') return `no access to this part of the vault (zone ${hit.zone === 'other' ? 'other' : hit.zone})`;
  if (hit.flags.includes('executable') && op !== 'read') return `zone ${hit.zone} is executable or read by other tools: agents never write or propose there`;
  const own = hit.zone !== 'agent_home' || hit.owner === agent;
  const has = (list: string[]) => list.includes(hit.zone) && own;
  if (op === 'append') {
    if (path.toLowerCase() === AGENT_LOG.toLowerCase()) return 'the Agent Log is written by the system only';
    return hit.zone === 'logs' && p.append.some((a) => a.slice(5).toLowerCase() === base(path).toLowerCase()) ? true : 'you may not append to this log';
  }
  if (hit.flags.includes('append_only')) return op === 'read' && has(p.read) ? true : 'logs are append-only: use vault_append';
  if (op === 'read') return has(p.read) || has(p.write) || has(p.propose) ? true : `you may not read zone ${hit.zone}`;
  if (op === 'write') return has(p.write) ? true : has(p.propose) ? `you may only propose changes in zone ${hit.zone}: use vault_propose` : `you may not write to zone ${hit.zone}`;
  return has(p.propose) || has(p.write) ? true : `you may not propose changes in zone ${hit.zone}`;
}

/** Зоны, которые агент может читать — фильтр поиска в SQL (`agent_home` — только своя: `agent_home:<id>`). */
export function readableZones(p: VaultPolicy | undefined, agent: string): string[] {
  if (!p) return [];
  return [...new Set([...p.read, ...p.write, ...p.propose])].filter((zn) => !FORBIDDEN_FOR_AGENTS.has(zn)).map((zn) => (zn === 'agent_home' ? `agent_home:${agent}` : zn));
}

/** Строка лога по правилу vault: `- 2026-10-05 09:12 · created note · Inbox/Dentist.md · src:sweden`. */
export function logLine(at: { date: string; time: string }, what: string, details: string, src: string): string {
  const clean = (s: string, max: number) => s.replace(/[\r\n]+/g, ' ').replace(/\s*·\s*/g, ' - ').replace(/\s+/g, ' ').trim().slice(0, max);
  return `- ${at.date} ${at.time} · ${clean(what, 80)} · ${clean(details, 300)} · src:${clean(src, 40)}`;
}
export const LOG_LINE = /^- \d{4}-\d{2}-\d{2} \d{2}:\d{2} · [^·\n]+ · [^·\n]* · src:[\w.-]+$/;
