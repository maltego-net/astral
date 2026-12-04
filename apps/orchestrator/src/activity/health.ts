// Здоровье сервера (6.5): health.json от root-сборщика (scripts/deploy/health-collect.mjs) — только чтение, любое поле может
// отсутствовать; плюс то, что оркестратор видит сам: бэкапы, размер БД. Root оркестратору не нужен.
import fs from 'node:fs';
import path from 'node:path';

export interface Health {
  at: string;
  system: { uptimeSec: number | null; load: (number | null)[] | null; memTotal: number | null; memAvailable: number | null; swapTotal: number | null; swapFree: number | null; cpuTempC: number | null };
  disks: { mount: string; total: number; free: number }[];
  smart: { device: string | null; passed: boolean | null; reallocated: number | null; pending: number | null; mediaErrors: number | null; powerOnHours: number | null; tempC: number | null }[] | null;
  battery: { status: string | null; capacity: number | null; wearPct: number | null; cycles: number | null; tempC: number | null; acOnline: boolean | null; chargeLimit: number | null } | null;
  units: { name: string; installed: boolean; active: string | null; restarts: number | null; since: string | null; downSince: string | null }[];
  tailscale: { online: boolean | null; ip: string | null; serve: boolean | null } | null;
  updates: { security: number | null; rebootRequired: boolean | null; rebootSince: string | null } | null;
  ntp: { synced: boolean | null } | null;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown) => (typeof v === 'string' ? v : null);
const bool = (v: unknown) => (typeof v === 'boolean' ? v : null);
const arr = (v: unknown) => (Array.isArray(v) ? v : []);

/** health.json → Health; битый файл — null. Пропущенные поля — null, лишние — мимо. */
export function parseHealth(text: string): Health | null {
  let raw: Obj | null;
  try {
    raw = obj(JSON.parse(text));
  } catch {
    return null;
  }
  if (!raw || !str(raw.at)) return null;
  const sys = obj(raw.system) ?? {};
  const bat = obj(raw.battery);
  const ts = obj(raw.tailscale);
  const up = obj(raw.updates);
  const ntp = obj(raw.ntp);
  return {
    at: str(raw.at)!,
    system: {
      uptimeSec: num(sys.uptimeSec),
      load: Array.isArray(sys.load) ? sys.load.map(num) : null,
      memTotal: num(sys.memTotal),
      memAvailable: num(sys.memAvailable),
      swapTotal: num(sys.swapTotal),
      swapFree: num(sys.swapFree),
      cpuTempC: num(sys.cpuTempC),
    },
    disks: arr(raw.disks).map(obj).filter((d): d is Obj => !!d && !!str(d.mount) && num(d.total) !== null && num(d.free) !== null).map((d) => ({ mount: str(d.mount)!, total: num(d.total)!, free: num(d.free)! })),
    smart: Array.isArray(raw.smart)
      ? raw.smart.map(obj).filter((d): d is Obj => !!d).map((d) => ({ device: str(d.device), passed: bool(d.passed), reallocated: num(d.reallocated), pending: num(d.pending), mediaErrors: num(d.mediaErrors), powerOnHours: num(d.powerOnHours), tempC: num(d.tempC) }))
      : null,
    battery: bat ? { status: str(bat.status), capacity: num(bat.capacity), wearPct: num(bat.wearPct), cycles: num(bat.cycles), tempC: num(bat.tempC), acOnline: bool(bat.acOnline), chargeLimit: num(bat.chargeLimit) } : null,
    units: arr(raw.units).map(obj).filter((u): u is Obj => !!u && !!str(u.name)).map((u) => ({ name: str(u.name)!, installed: bool(u.installed) ?? true, active: str(u.active), restarts: num(u.restarts), since: str(u.since), downSince: str(u.downSince) })),
    tailscale: ts ? { online: bool(ts.online), ip: str(ts.ip), serve: bool(ts.serve) } : null,
    updates: up ? { security: num(up.security), rebootRequired: bool(up.rebootRequired), rebootSince: str(up.rebootSince) } : null,
    ntp: ntp ? { synced: bool(ntp.synced) } : null,
  };
}

/** health.json и его возраст; файла нет — null (сборщик не поставлен). */
export function readHealth(file: string, now: number): { health: Health | null; ageMin: number } | null {
  try {
    const st = fs.statSync(file);
    return { health: parseHealth(fs.readFileSync(file, 'utf8')), ageMin: (now - st.mtimeMs) / 60_000 };
  } catch {
    return null;
  }
}

/** Бэкапы VACUUM INTO — <data>/backups/kityz-*.db (scripts/deploy/backup.mjs). */
export function backups(dataDir: string): { latestAt: string | null; latestBytes: number | null; count: number } {
  let files: { at: number; size: number }[] = [];
  try {
    files = fs
      .readdirSync(path.join(dataDir, 'backups'))
      .filter((f) => /^kityz-.*\.db$/.test(f))
      .map((f) => fs.statSync(path.join(dataDir, 'backups', f)))
      .map((s) => ({ at: s.mtimeMs, size: s.size }));
  } catch {}
  const last = files.sort((a, b) => b.at - a.at)[0];
  return { latestAt: last ? new Date(last.at).toISOString() : null, latestBytes: last?.size ?? null, count: files.length };
}

export function fileSize(f: string): number | null {
  try {
    return fs.statSync(f).size;
  } catch {
    return null;
  }
}

/** Размер папки (скриншоты Replay): только верхний уровень — там плоско. */
export function dirSize(dir: string): number {
  try {
    return fs.readdirSync(dir).reduce((n, f) => n + (fs.statSync(path.join(dir, f), { throwIfNoEntry: false })?.size ?? 0), 0);
  } catch {
    return 0;
  }
}

/** Числа для истории (health_samples). */
export function sampleValues(h: Health | null, extra: { dbMb: number | null }): Record<string, number> {
  const v: Record<string, number | null | undefined> = { dbMb: extra.dbMb };
  if (h) {
    const pct = h.disks.map((d) => (d.total ? (d.free / d.total) * 100 : null)).filter((x): x is number => x !== null);
    v.diskFreePct = pct.length ? Math.round(Math.min(...pct) * 10) / 10 : null;
    v.cpuTemp = h.system.cpuTempC;
    v.memUsedPct = h.system.memTotal && h.system.memAvailable !== null ? Math.round((1 - h.system.memAvailable / h.system.memTotal) * 1000) / 10 : null;
    v.load1 = h.system.load?.[0] ?? null;
    v.batWear = h.battery?.wearPct;
    v.batTemp = h.battery?.tempC;
    v.batCapacity = h.battery?.capacity;
    v.acOnline = h.battery?.acOnline === null || h.battery?.acOnline === undefined ? null : h.battery.acOnline ? 1 : 0;
    if (h.smart?.length) {
      v.smartRealloc = h.smart.reduce((n, s) => n + (s.reallocated ?? 0), 0);
      v.smartPending = h.smart.reduce((n, s) => n + (s.pending ?? 0), 0);
    }
    v.securityUpdates = h.updates?.security;
  }
  return Object.fromEntries(Object.entries(v).filter((e): e is [string, number] => typeof e[1] === 'number'));
}
