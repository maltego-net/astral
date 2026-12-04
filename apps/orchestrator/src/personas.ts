// Персоны агентов: agents/<id>/persona.yaml + instructions.md. Читаются при старте, ошибка — отказ стартовать.
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { Persona, ZonesConfig, buildZones, checkPolicy, type AgentId, type Zones } from '@kityz/core';

export interface Agent {
  persona: Persona;
  /** Текст instructions.md. */
  instructions: string;
}
export type Agents = ReadonlyMap<AgentId, Agent>;

/** Зоны vault из `config/vault-zones.yaml` (жёсткие зоны добавляет buildZones). */
export function loadZones(repoRoot: string): Zones {
  const file = path.join(repoRoot, 'config', 'vault-zones.yaml');
  const r = ZonesConfig.safeParse(parseYaml(fs.readFileSync(file, 'utf8')));
  if (!r.success) throw new Error(`${file}:
${z.prettifyError(r.error)}`);
  return buildZones(r.data);
}

/** Загружает все `agents/*\/persona.yaml` из `repoRoot` (нет `agents/` — `agents.example/`, 6.6); бросает с понятным текстом, если что-то не так. */
export function loadAgents(repoRoot: string): Agents {
  const base = fs.existsSync(path.join(repoRoot, 'agents')) ? 'agents' : 'agents.example';
  const dir = path.join(repoRoot, base);
  const agents = new Map<AgentId, Agent>();
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []) {
    const file = path.join(dir, name, 'persona.yaml');
    if (!fs.existsSync(file)) continue;
    let raw: unknown;
    try {
      raw = parseYaml(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      throw new Error(`${file}: invalid YAML: ${(e as Error).message}`);
    }
    const r = Persona.safeParse(raw);
    if (!r.success) throw new Error(`${file}:\n${z.prettifyError(r.error)}`);
    if (r.data.id !== name) throw new Error(`${file}: id "${r.data.id}" must match the folder name "${name}"`);
    // в persona.yaml путь вида agents/<id>/instructions.md — и для примеров (setup копирует их в agents/)
    const instr = path.join(repoRoot, r.data.instructions.replace(/^agents\//, `${base}/`));
    if (!fs.existsSync(instr)) throw new Error(`${file}: instructions file not found: ${r.data.instructions}`);
    // права на vault сверяются с зонами при старте: private / executable / hidden и неизвестные зоны — ошибка загрузки
    const bad = r.data.vault && checkPolicy(r.data.vault, loadZones(repoRoot));
    if (bad) throw new Error(`${file}: ${bad}`);
    agents.set(r.data.id, { persona: r.data, instructions: fs.readFileSync(instr, 'utf8') });
  }
  if (!agents.size) throw new Error(`no personas found in ${dir}`);
  return agents;
}
