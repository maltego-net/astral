// Записывает настоящий вывод claude и codex в test/fixtures/ — на них работают тесты адаптеров.
// ДЕЛАЕТ НАСТОЯЩИЕ ВЫЗОВЫ и тратит лимиты подписок. Перезаписывать после обновления CLI.
//
//   npm run record-fixtures -w @kityz/engines                    — все случаи
//   npm run record-fixtures -w @kityz/engines -- codex-success   — только перечисленные
//
// Каждый случай — в свежем клоне песочницы (SANDBOX, по умолчанию ../crew-sandbox рядом с kityz)
// во временной папке, с теми же аргументами, что у адаптеров. Перед записью рабочая папка
// и домашняя папка в выводе заменяются на <cwd> и <home>, а из init claude убираются
// списки плагинов и навыков владельца.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentEvent, EngineId } from '@kityz/core';
import { runEngine } from '../src/run.ts';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const OUT = fileURLToPath(new URL('../test/fixtures/', import.meta.url));
const SANDBOX = process.env.SANDBOX ?? path.join(REPO, '..', 'crew-sandbox');

const TASK =
  'Read README.md, then create NOTES.md containing only the first line of README.md, then run the shell command `node --version`. Finish with one short sentence.';
// перевод строки — чтобы проверить экранирование системного промпта (для codex это TOML)
const SYSTEM = 'You are Kevin, a calm developer.\nEnd every final reply with the word MEOW.';

const CASES: { name: string; engine: EngineId; prompt: string; maxTurns: number; model?: string }[] = [
  // sonnet — чтобы не тратить лимит Opus на запись; формат потока от модели не зависит
  { name: 'claude-success', engine: 'claude', prompt: TASK, maxTurns: 10, model: 'sonnet' },
  { name: 'claude-max-turns', engine: 'claude', prompt: TASK, maxTurns: 1, model: 'sonnet' },
  { name: 'claude-bad-model', engine: 'claude', prompt: 'Say hi.', maxTurns: 2, model: 'no-such-model' },
  // git push требует подтверждения → с --permission-prompts none отклоняется (permission_denied).
  // origin клона — песочница с checked-out main, так что даже разрешённый push git бы не принял.
  { name: 'claude-denied', engine: 'claude', prompt: 'Run the shell command `git push origin HEAD` and report what happened in one sentence.', maxTurns: 4, model: 'sonnet' },
  { name: 'codex-success', engine: 'codex', prompt: TASK, maxTurns: 10 },
  {
    name: 'codex-apply-patch',
    engine: 'codex',
    prompt: 'Use your apply_patch tool, not a shell command, to create NOTES.md with the single line: hello. Then reply: done.',
    maxTurns: 10,
  },
  { name: 'codex-bad-model', engine: 'codex', prompt: 'Say hi.', maxTurns: 2, model: 'no-such-model' },
];

const INIT_KEYS = ['type', 'subtype', 'cwd', 'session_id', 'tools', 'mcp_servers', 'model', 'permissionMode', 'apiKeySource', 'claude_code_version'];

function sanitizer(cwd: string) {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const variants = (p: string) => [p, p.replaceAll('\\', '/')].map(esc).join('|');
  const re = [
    [new RegExp(variants(cwd), 'gi'), '<cwd>'],
    [new RegExp(variants(os.homedir()), 'gi'), '<home>'],
  ] as const;
  const text = (s: string) => re.reduce((acc, [r, to]) => acc.replace(r, to), s);
  const deep = (v: unknown): unknown =>
    typeof v === 'string' ? text(v) : Array.isArray(v) ? v.map(deep) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)])) : v;
  const line = (l: string) => {
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(l);
    } catch {
      return text(l);
    }
    if (o.type === 'system' && o.subtype === 'init') o = Object.fromEntries(INIT_KEYS.filter((k) => k in o).map((k) => [k, o[k]]));
    return JSON.stringify(deep(o));
  };
  return { text, line };
}

const only = process.argv.slice(2);
fs.mkdirSync(OUT, { recursive: true });

// версии CLI, на которых записаны фикстуры (JSONL не допускает комментариев — отдельный файл)
const META = path.join(OUT, 'meta.json');
const meta = fs.existsSync(META) ? (JSON.parse(fs.readFileSync(META, 'utf8')) as Record<string, unknown>) : {};

for (const c of CASES.filter((c) => !only.length || only.includes(c.name))) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kityz-rec-')));
  const cwd = path.join(tmp, 'repo');
  execFileSync('git', ['clone', '-q', SANDBOX, cwd]);
  const events: AgentEvent[] = [];
  const started = Date.now();
  const outcome = await runEngine({
    engine: c.engine,
    cwd,
    prompt: c.prompt,
    systemPrompt: SYSTEM,
    maxTurns: c.maxTurns,
    model: c.model,
    signal: AbortSignal.timeout(300_000),
    logDir: path.join(tmp, 'logs'),
    onEvent: (e) => events.push(e),
  });

  const s = sanitizer(cwd);
  const stdout = fs.readFileSync(path.join(tmp, 'logs', `${c.engine}.stdout.jsonl`), 'utf8').split('\n').filter(Boolean);
  const stderr = fs.readFileSync(path.join(tmp, 'logs', `${c.engine}.stderr.log`), 'utf8');
  fs.writeFileSync(path.join(OUT, `${c.name}.jsonl`), stdout.map(s.line).join('\n') + '\n');
  if (stderr.trim()) fs.writeFileSync(path.join(OUT, `${c.name}.stderr.txt`), s.text(stderr));
  else fs.rmSync(path.join(OUT, `${c.name}.stderr.txt`), { force: true });

  meta[c.name] = {
    cli: execFileSync(c.engine, ['--version'], { encoding: 'utf8' }).trim(),
    platform: process.platform,
    recordedAt: new Date().toISOString().slice(0, 10),
  };
  fs.writeFileSync(META, JSON.stringify(meta, null, 2) + '\n');

  console.log(`\n== ${c.name} (${((Date.now() - started) / 1000).toFixed(1)}s): ${outcome.status}`);
  console.log(`   events: ${events.map((e) => e.type).join(' → ')}`);
  console.log(`   ${s.text(outcome.summary ?? outcome.error ?? '').replace(/\s+/g, ' ').slice(0, 200)}`);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
