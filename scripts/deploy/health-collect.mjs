// Сборщик здоровья сервера (6.5): root-таймер kityz-health.timer, раз в 5 мин. Пишет атомарно (tmp + rename)
// <out>/health.json 0640 root:kityz; оркестратор только читает. Без сети, без аргументов от оркестратора: читает /proc, /sys,
// smartctl, systemctl, tailscale, apt, timedatectl. Любое поле может отсутствовать — тогда null.
// Если kityz-orchestrator не active дольше 5 мин — запускает kityz-push-direct.service (пуш напрямую), не чаще раза в 6 ч.
// Установка — копией в /usr/local/lib/kityz (root, 0755) из server-setup.sh: root не исполняет код из /srv/kityz.
// Только stdlib, без зависимостей.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const UNITS = ['kityz-orchestrator', 'kityz-runner', 'kityz-browserd', 'kityz-whisper', 'tailscaled'];
const DOWN_MS = 5 * 60_000;
const PUSH_EVERY_MS = 6 * 3_600_000;

const num = (v) => {
  const n = typeof v === 'string' ? Number(v.trim()) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};

/** /proc/meminfo → байты. */
export function parseMeminfo(text) {
  if (!text) return null;
  const kb = (k) => num(new RegExp(`^${k}:\\s+(\\d+)`, 'm').exec(text)?.[1]);
  const b = (k) => (kb(k) === null ? null : kb(k) * 1024);
  return { memTotal: b('MemTotal'), memAvailable: b('MemAvailable'), swapTotal: b('SwapTotal'), swapFree: b('SwapFree') };
}

/** Температура CPU, °C: зоны x86_pkg_temp / coretemp / k10temp / cpu, иначе максимум по всем (acpitz и т. п.). */
export function cpuTemp(zones) {
  const ok = zones.filter((z) => num(z.temp) !== null && num(z.temp) > 0);
  const cpu = ok.filter((z) => /x86_pkg|coretemp|k10temp|cpu/i.test(z.type ?? ''));
  const pick = (cpu.length ? cpu : ok).map((z) => num(z.temp) / 1000);
  return pick.length ? Math.round(Math.max(...pick) * 10) / 10 : null;
}

/**
 * Батарея из /sys/class/power_supply: read(rel) → текст или null. Износ — 100 − energy_full / energy_full_design
 * (или charge_*). Порог заряда — charge_control_end_threshold ядра или health_mode acer-wmi-battery (80 %).
 */
export function parseBattery(names, read) {
  const bat = names.find((n) => /^BAT/i.test(n));
  if (!bat) return null;
  const r = (f) => read(`${bat}/${f}`)?.trim() ?? null;
  const full = num(r('energy_full')) ?? num(r('charge_full'));
  const design = num(r('energy_full_design')) ?? num(r('charge_full_design'));
  const ac = names.find((n) => /^(AC|ADP|ACAD)/i.test(n));
  const temp = num(r('temp'));
  const threshold = num(r('charge_control_end_threshold'));
  const acerHealth = read('acer-wmi-battery/health_mode')?.trim();
  return {
    status: r('status'),
    capacity: num(r('capacity')),
    wearPct: full !== null && design ? Math.round((100 - (full / design) * 100) * 10) / 10 : null,
    cycles: num(r('cycle_count')) || null,
    tempC: temp === null ? null : Math.round(temp) / 10,
    acOnline: ac ? num(read(`${ac}/online`)) === 1 : null,
    chargeLimit: threshold !== null && threshold < 100 ? threshold : acerHealth === '1' ? 80 : null,
  };
}

/** `smartctl -j -H -A` (ATA и NVMe) → итог по диску. */
export function parseSmart(json) {
  if (!json || typeof json !== 'object') return null;
  const attrs = json.ata_smart_attributes?.table ?? [];
  const attr = (id) => {
    const a = attrs.find((x) => x.id === id);
    return a ? num(a.raw?.value) : null;
  };
  const nvme = json.nvme_smart_health_information_log;
  return {
    device: json.device?.name ?? null,
    passed: typeof json.smart_status?.passed === 'boolean' ? json.smart_status.passed : null,
    reallocated: attr(5),
    pending: attr(197),
    mediaErrors: nvme ? num(nvme.media_errors) : null,
    powerOnHours: num(json.power_on_time?.hours) ?? attr(9) ?? (nvme ? num(nvme.power_on_hours) : null),
    tempC: num(json.temperature?.current) ?? (nvme ? num(nvme.temperature) : null),
  };
}

/** `tailscale status --json` → онлайн и свой IPv4. */
export function parseTailscale(json) {
  if (!json || typeof json !== 'object') return null;
  const ips = json.Self?.TailscaleIPs ?? json.TailscaleIPs ?? [];
  return { online: json.BackendState === 'Running' && json.Self?.Online !== false, ip: ips.find((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip)) ?? null };
}

/** `systemctl show -p Id,LoadState,ActiveState,NRestarts,StateChangeTimestamp --timestamp=unix u1 u2 …` → по юниту. */
export function parseUnits(text) {
  if (!text) return [];
  return text
    .split(/\n\s*\n/)
    .map((block) => Object.fromEntries(block.split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])))
    .filter((u) => u.Id)
    .map((u) => {
      const ts = /^@(\d+)$/.exec(u.StateChangeTimestamp ?? '')?.[1];
      return { name: u.Id.replace(/\.service$/, ''), installed: u.LoadState !== 'not-found', active: u.ActiveState ?? null, restarts: num(u.NRestarts), since: ts ? new Date(Number(ts) * 1000).toISOString() : null };
    });
}

/** `apt list --upgradable` → сколько из -security. */
export function parseApt(text) {
  if (text === null || text === undefined) return null;
  return text.split('\n').filter((l) => /\/[^\s]*-security[\s,]/.test(l)).length;
}

/**
 * Состояние между запусками: с какого момента юнит не active и когда был пуш напрямую.
 * Возвращает новое состояние и нужно ли запускать kityz-push-direct.
 */
export function downState(units, prev, now) {
  const downSince = {};
  for (const u of units) if (u.installed && u.active !== 'active') downSince[u.name] = prev.downSince?.[u.name] ?? new Date(now).toISOString();
  const orch = downSince['kityz-orchestrator'];
  const push = !!orch && now - Date.parse(orch) >= DOWN_MS && (!prev.pushDirectAt || now - Date.parse(prev.pushDirectAt) >= PUSH_EVERY_MS);
  return { state: { downSince, pushDirectAt: push ? new Date(now).toISOString() : (prev.pushDirectAt ?? null) }, push };
}

/** tmp + rename в той же папке: читатель видит старый файл или новый целиком, никогда — половину. */
export function writeAtomic(file, text, mode = 0o640) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, text, { mode });
  fs.renameSync(tmp, file);
}

/** Сбор: io = { exec(cmd, args) → stdout | null, read(path) → text | null, list(dir) → string[], statfs(path), exists(path), mtime(path) }. */
export function collect(io, now = Date.now(), dataDir = '/var/lib/kityz') {
  const json = (s) => {
    try {
      return s ? JSON.parse(s) : null;
    } catch {
      return null;
    }
  };
  const load = io.read('/proc/loadavg')?.trim().split(/\s+/).slice(0, 3).map(num) ?? null;
  // AMD/Intel: hwmon k10temp / zenpower / coretemp точнее зон ACPI
  const hwmon = io.list('/sys/class/hwmon').map((h) => ({ type: io.read(`/sys/class/hwmon/${h}/name`)?.trim(), temp: io.read(`/sys/class/hwmon/${h}/temp1_input`) })).filter((h) => /k10temp|zenpower|coretemp/.test(h.type ?? ''));
  const zones = io.list('/sys/class/thermal').filter((z) => z.startsWith('thermal_zone')).map((z) => ({ type: io.read(`/sys/class/thermal/${z}/type`)?.trim(), temp: io.read(`/sys/class/thermal/${z}/temp`) }));
  const disk = (mount) => {
    const s = io.statfs(mount);
    return s ? { mount, total: s.blocks * s.bsize, free: s.bavail * s.bsize } : null;
  };
  const scan = json(io.exec('smartctl', ['--scan', '-j']));
  const smart = scan ? (scan.devices ?? []).map((d) => parseSmart(json(io.exec('smartctl', ['-j', '-H', '-A', d.name])))).filter(Boolean) : null;
  const units = parseUnits(io.exec('systemctl', ['show', '-p', 'Id,LoadState,ActiveState,NRestarts,StateChangeTimestamp', '--timestamp=unix', ...UNITS.map((u) => `${u}.service`)]));
  const ts = parseTailscale(json(io.exec('tailscale', ['status', '--json'])));
  const serve = io.exec('tailscale', ['serve', 'status', '--json']);
  const ntp = io.exec('timedatectl', ['show', '-p', 'NTPSynchronized', '--value'])?.trim();
  const reboot = io.exists('/var/run/reboot-required');
  return {
    at: new Date(now).toISOString(),
    system: {
      uptimeSec: num(io.read('/proc/uptime')?.split(/\s+/)[0]) === null ? null : Math.round(num(io.read('/proc/uptime').split(/\s+/)[0])),
      load,
      ...(parseMeminfo(io.read('/proc/meminfo')) ?? { memTotal: null, memAvailable: null, swapTotal: null, swapFree: null }),
      cpuTempC: cpuTemp(hwmon.length ? hwmon.map((h) => ({ ...h, type: 'cpu' })) : zones),
    },
    disks: [disk('/'), disk(dataDir)].filter(Boolean),
    smart,
    battery: parseBattery(io.list('/sys/class/power_supply'), (rel) => io.read(rel.startsWith('acer-wmi-battery/') ? `/sys/bus/wmi/drivers/${rel}` : `/sys/class/power_supply/${rel}`)),
    units,
    tailscale: ts ? { ...ts, serve: serve === null ? null : !!json(serve) && Object.keys(json(serve)).length > 0 } : null,
    updates: { security: parseApt(io.exec('apt', ['list', '--upgradable'])), rebootRequired: reboot, rebootSince: reboot ? io.mtime('/var/run/reboot-required') : null },
    ntp: { synced: ntp === 'yes' ? true : ntp === 'no' ? false : null },
  };
}

const realIo = {
  exec(cmd, args) {
    try {
      return execFileSync(cmd, args, { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C' } });
    } catch (e) {
      // smartctl отдаёт JSON и с ненулевым кодом (биты предупреждений)
      return typeof e.stdout === 'string' && e.stdout ? e.stdout : null;
    }
  },
  read(p) {
    try {
      return fs.readFileSync(p, 'utf8');
    } catch {
      return null;
    }
  },
  list(dir) {
    try {
      return fs.readdirSync(dir);
    } catch {
      return [];
    }
  },
  statfs(p) {
    try {
      return fs.statfsSync(p);
    } catch {
      return null;
    }
  },
  exists: (p) => fs.existsSync(p),
  mtime(p) {
    try {
      return fs.statSync(p).mtime.toISOString();
    } catch {
      return null;
    }
  },
};

function main() {
  const out = process.env.HEALTH_DIR ?? '/var/lib/kityz/health';
  const data = process.env.KITYZ_DATA ?? '/var/lib/kityz';
  const now = Date.now();
  const health = collect(realIo, now, data);
  const stateFile = path.join(out, 'state.json');
  let prev = {};
  try {
    prev = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {}
  const { state, push } = downState(health.units, prev, now);
  health.units = health.units.map((u) => ({ ...u, downSince: state.downSince[u.name] ?? null }));
  writeAtomic(path.join(out, 'health.json'), `${JSON.stringify(health, null, 1)}\n`);
  writeAtomic(stateFile, JSON.stringify(state), 0o600);
  if (push) realIo.exec('systemctl', ['start', '--no-block', 'kityz-push-direct.service']);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
