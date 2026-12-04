// Библиотека навыков машины (System → Skills, как в Hermes): что установлено у движков агентов в домашней папке
// раннера — навыки Claude Code и Codex, плагины и каталоги маркетплейсов. Только чтение; ничего не ставит.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { SkillsCatalog } from '@kityz/core';

const cut = (s: unknown, n: number) => (typeof s === 'string' ? s.trim().replace(/\s+/g, ' ').slice(0, n) : '');
const json = async (f: string): Promise<any> => {
  try {
    return JSON.parse(await fs.readFile(f, 'utf8'));
  } catch {
    return null;
  }
};

/** name и description из шапки SKILL.md: строкой, в кавычках или блоком `>` / `|`. */
export function frontmatter(text: string): { name?: string; description?: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return {};
  const lines = m[1]!.split(/\r?\n/);
  const out: { name?: string; description?: string } = {};
  for (let i = 0; i < lines.length; i++) {
    const kv = /^(name|description):\s*(.*)$/.exec(lines[i]!);
    if (!kv) continue;
    let v = kv[2]!.trim();
    if (/^[>|][-+]?$/.test(v)) {
      const block: string[] = [];
      while (i + 1 < lines.length && /^(\s+\S|\s*$)/.test(lines[i + 1]!)) block.push(lines[++i]!.trim());
      v = block.join(' ');
    }
    out[kv[1] as 'name' | 'description'] = v.replace(/^(['"])([\s\S]*)\1$/, '$2');
  }
  return out;
}

/** Папки `<dir>/<навык>/SKILL.md`; папка без SKILL.md — не навык. */
async function skillsIn(dir: string): Promise<{ name: string; description: string }[]> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return [];
  }
  const out: { name: string; description: string }[] = [];
  for (const n of names.sort()) {
    try {
      const f = frontmatter(await fs.readFile(path.join(dir, n, 'SKILL.md'), 'utf8'));
      out.push({ name: cut(f.name || n, 120), description: cut(f.description, 400) });
    } catch {}
  }
  return out;
}

/** Путь к claude из PATH раннера (у crew — ~/.local/bin/claude); не нашёлся — просто `claude`. */
async function claudeBin(): Promise<string> {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    const file = path.join(dir, process.platform === 'win32' ? 'claude.exe' : 'claude');
    try {
      await fs.access(file);
      return file;
    } catch {}
  }
  return 'claude';
}

export async function scanSkills(home = os.homedir()): Promise<SkillsCatalog> {
  const claude = path.join(home, '.claude');
  const skills: SkillsCatalog['skills'] = [
    ...(await skillsIn(path.join(claude, 'skills'))).map((s) => ({ ...s, engine: 'claude' as const, source: 'personal' })),
    ...(await skillsIn(path.join(home, '.codex', 'skills'))).map((s) => ({ ...s, engine: 'codex' as const, source: 'personal' })),
  ];

  // плагины Claude Code: installed_plugins.json (v2) и enabledPlugins из settings.json
  const enabled = ((await json(path.join(claude, 'settings.json')))?.enabledPlugins ?? {}) as Record<string, boolean>;
  const installed = ((await json(path.join(claude, 'plugins', 'installed_plugins.json')))?.plugins ?? {}) as Record<string, { installPath?: string; version?: string }[]>;
  const plugins: SkillsCatalog['plugins'] = [];
  for (const [id, entries] of Object.entries(installed).slice(0, 500)) {
    const e = Array.isArray(entries) ? entries[0] : undefined;
    if (!e?.installPath) continue;
    const [name = id, marketplace = ''] = id.split('@');
    const manifest = await json(path.join(e.installPath, '.claude-plugin', 'plugin.json'));
    const own = await skillsIn(path.join(e.installPath, 'skills'));
    skills.push(...own.map((s) => ({ ...s, engine: 'claude' as const, source: `plugin ${cut(name, 150)}` })));
    plugins.push({ id: cut(id, 160), name: cut(name, 120), marketplace: cut(marketplace, 120), version: cut(e.version ?? manifest?.version, 60), description: cut(manifest?.description, 400), enabled: enabled[id] === true, skills: own.map((s) => s.name).slice(0, 500) });
  }

  // что можно поставить: каталоги подключённых маркетплейсов
  const known = ((await json(path.join(claude, 'plugins', 'known_marketplaces.json'))) ?? {}) as Record<string, { installLocation?: string }>;
  const marketplaces: SkillsCatalog['marketplaces'] = [];
  for (const [name, m] of Object.entries(known).slice(0, 50)) {
    const cat = m?.installLocation ? await json(path.join(m.installLocation, '.claude-plugin', 'marketplace.json')) : null;
    const list: Record<string, unknown>[] = Array.isArray(cat?.plugins) ? cat.plugins : [];
    marketplaces.push({ name: cut(name, 120), plugins: list.slice(0, 2_000).map((p) => ({ name: cut(p.name, 120), description: cut(p.description, 400), category: cut(p.category, 60) })).filter((p) => p.name) });
  }

  const catalog = { skills: skills.slice(0, 2_000), plugins, marketplaces, host: { user: cut(os.userInfo().username, 64), claude: cut(await claudeBin(), 400) } };
  // ponytail: сообщение раннера ≤ 1 МБ — огромные каталоги теряют описания, а не весь ответ
  if (JSON.stringify(catalog).length > 900_000) for (const mk of marketplaces) for (const p of mk.plugins) p.description = p.description.slice(0, 100);
  if (JSON.stringify(catalog).length > 900_000) for (const mk of marketplaces) for (const p of mk.plugins) p.description = '';
  return catalog;
}
