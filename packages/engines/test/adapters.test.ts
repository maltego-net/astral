// Разбор настоящего вывода CLI (test/fixtures, записан скриптом record-fixtures) без запуска движков.
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseOrchestratorMessage, type AgentEvent } from '@kityz/core';
import { claude, codex, detectLimit, runEngine, unwrapShell, type EngineSpec } from '../src/index.ts';

const fixture = (name: string) =>
  fs
    .readFileSync(new URL(`./fixtures/${name}.jsonl`, import.meta.url), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as unknown);

/** Проигрывает фикстуру через парсер; рабочая папка в фикстурах заменена на `<cwd>`. */
function replay(spec: EngineSpec, name: string) {
  const p = spec.parser('<cwd>');
  const events = fixture(name).flatMap((m) => p.line(m));
  return { events, types: events.map((e) => e.type), outcome: p.outcome(0), turns: p.turns };
}
const find = <T extends AgentEvent['type']>(events: AgentEvent[], type: T) =>
  events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type);

describe('claude', () => {
  it('успешный прогон: чтение, команда, правка, ответ; пути относительно worktree', () => {
    const r = replay(claude, 'claude-success');
    // порядок шагов выбирает модель и меняется от записи к записи; формат — нет
    expect(r.types[0]).toBe('started');
    expect(r.types.slice(-3)).toEqual(['message', 'usage', 'done']);
    expect([...r.types].sort()).toEqual(['done', 'editing', 'message', 'reading', 'running', 'started', 'usage']);
    // 6.5: числа из итогового result как есть
    expect(find(r.events, 'usage')[0]).toEqual({ type: 'usage', input: 6, output: 325, cacheRead: 32453, costUsd: 0.015408600000000001 });
    expect(find(r.events, 'reading')[0]!.path).toBe('README.md');
    expect(find(r.events, 'editing')[0]!.path).toBe('NOTES.md');
    expect(find(r.events, 'running')[0]!.command).toBe('node --version');
    expect(r.outcome).toMatchObject({ status: 'done', summary: expect.stringMatching(/MEOW$/) }); // системный промпт дошёл
    expect(r.outcome.sessionId).toBe((r.events[0] as { sessionId?: string }).sessionId);
    expect(r.turns).toBe(3);
  });

  it('отклонённое разрешение → needs_approval с описанием команды', () => {
    const r = replay(claude, 'claude-denied');
    expect(r.types.filter((t) => t !== 'usage')).toEqual(['started', 'running', 'needs_approval', 'message', 'done']);
    expect(find(r.events, 'needs_approval')[0]!.action).toMatch(/^(Bash|PowerShell): git push origin HEAD$/);
  });

  it('лимит ходов → failed', () => {
    const r = replay(claude, 'claude-max-turns');
    expect(r.outcome).toMatchObject({ status: 'failed', error: expect.stringMatching(/^max turns reached/) });
    expect(r.types.at(-1)).toBe('error');
  });

  it('неизвестная модель (success + is_error + 404) → failed с текстом API', () => {
    const r = replay(claude, 'claude-bad-model');
    expect(r.outcome).toMatchObject({ status: 'failed', error: expect.stringMatching(/^API error 404: .*no-such-model/) });
    expect(r.types).not.toContain('usage'); // одни нули — данных нет, события нет
  });

  it('истёкший вход → limit на 30 мин (задачу берёт запасной движок), текст начинается с login expired', () => {
    const p = claude.parser('<cwd>');
    p.line({ type: 'result', subtype: 'success', is_error: true, result: 'Failed to authenticate: OAuth session expired and could not be refreshed', session_id: 's1' });
    const o = p.outcome(1);
    expect(o).toMatchObject({ status: 'limit', error: expect.stringMatching(/^login expired/) });
    expect(Date.parse((o as { resetAt: string }).resetAt) - Date.now()).toBeGreaterThan(25 * 60_000);
  });

  it('rate_limit_event со статусом не allowed + ошибка → limit с временем сброса', () => {
    // синтетика по формату записанного rate_limit_event: настоящий отказ по лимиту ещё не ловили
    const p = claude.parser('<cwd>');
    p.line({ type: 'system', subtype: 'init', session_id: 's1' });
    expect(p.line({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', resetsAt: 1790776200, rateLimitType: 'five_hour' } })).toEqual([
      { type: 'limit_warning', resetAt: '2026-09-30T13:50:00.000Z' },
    ]);
    expect(p.outcome(0).status).toBe('failed'); // предупреждение — ещё не лимит
    expect(p.line({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', resetsAt: 1790776200 } })).toEqual([]); // один раз за запуск
    p.line({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1790776200, rateLimitType: 'five_hour' } });
    const events = p.line({ type: 'result', subtype: 'success', is_error: true, result: 'Five-hour limit reached', session_id: 's1' });
    expect(events).toEqual([{ type: 'limit_reached', resetAt: '2026-09-30T13:50:00.000Z' }]);
    expect(p.outcome(1)).toMatchObject({ status: 'limit', resetAt: '2026-09-30T13:50:00.000Z', sessionId: 's1' });
  });

  it('rate_limit_event: окно загружено на 90% → limit_warning с временем сброса этого окна; 16% — тишина', () => {
    const p = claude.parser('<cwd>');
    const ev = (u5: number, u7: number) => ({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: 1790794200, unifiedWindows: { five_hour: { utilization: u5, resetsAt: 1790794200 }, seven_day: { utilization: u7, resetsAt: 1791086400 } } } });
    expect(p.line(ev(0.16, 0.24))).toEqual([]);
    expect(p.line(ev(0.5, 0.93))).toEqual([{ type: 'limit_warning', resetAt: new Date(1791086400 * 1000).toISOString() }]);
  });

  it('нет result в потоке → failed', () => {
    expect(claude.parser('<cwd>').outcome(1)).toMatchObject({ status: 'failed', error: expect.stringMatching(/code 1 without a result/) });
  });

  it('аргументы: изоляция, явный список инструментов, лимит ходов, системный промпт и модель по наличию', () => {
    const win = claude.args({ prompt: 'x', systemPrompt: 'You are Kevin.', maxTurns: 7, model: 'sonnet' }, 'win32');
    expect(win).toEqual(expect.arrayContaining(['-p', '--setting-sources', '', '--strict-mcp-config', '--permission-prompts', 'none']));
    expect(win).not.toContain('--safe-mode'); // он выключает и наш MCP
    expect(win).not.toContain('--mcp-config'); // без Team MCP — без конфига
    expect(win.slice(win.indexOf('--max-turns'), win.indexOf('--max-turns') + 2)).toEqual(['--max-turns', '7']);
    expect(win.slice(win.indexOf('--append-system-prompt'), win.indexOf('--append-system-prompt') + 2)).toEqual(['--append-system-prompt', 'You are Kevin.']);
    const tools = win[win.indexOf('--tools') + 1]!.split(',');
    expect(tools).toContain('PowerShell');
    for (const t of ['RemoteTrigger', 'PushNotification', 'CronCreate', 'SendMessage']) expect(tools).not.toContain(t);

    // веб, навыки и план — у всех; без субагентов (дорого); без правок и shell в режиме только чтения
    for (const t of ['WebSearch', 'WebFetch', 'Skill', 'TodoWrite']) expect(tools).toContain(t);
    expect(tools).not.toContain('Agent');
    expect(win).not.toContain('--effort');
    const hard = claude.args({ prompt: 'x', systemPrompt: '', maxTurns: 3, effort: 'xhigh' }, 'linux');
    expect(hard.slice(hard.indexOf('--effort'), hard.indexOf('--effort') + 2)).toEqual(['--effort', 'xhigh']);
    const ro = claude.args({ prompt: 'x', systemPrompt: '', maxTurns: 3, access: 'read' }, 'win32');
    expect(ro).toContain('--restricted');
    expect(ro[ro.indexOf('--tools') + 1]).toBe('Read,Glob,Grep,WebSearch,WebFetch,Skill,TodoWrite');
    expect(ro).not.toContain('acceptEdits');
    expect(ro.slice(ro.indexOf('--allowedTools') + 1, ro.indexOf('--max-turns'))).toEqual(['Skill', 'TodoWrite']);
    // навыки и плагины — только у отдельной учётки агентов
    const ext = claude.args({ prompt: 'x', systemPrompt: '', maxTurns: 3, extensions: true }, 'linux');
    expect(ext.slice(ext.indexOf('--setting-sources'), ext.indexOf('--setting-sources') + 2)).toEqual(['--setting-sources', 'user']);

    const linux = claude.args({ prompt: 'x', systemPrompt: '', maxTurns: 1 }, 'linux');
    expect(linux[linux.indexOf('--tools') + 1]).not.toMatch(/PowerShell/);
    expect(linux).not.toContain('--append-system-prompt');
    expect(linux).not.toContain('--model');
  });
});

describe('Team MCP в движках', () => {
  const mcp = { command: 'C:\node.exe', args: ['C:\kityz\team-mcp\main.ts'], env: { KITYZ_API: 'http://127.0.0.1:7420/', KITYZ_JOB_TOKEN: 't'.repeat(40) } };

  it('claude: сервер в --mcp-config, инструменты разрешены одним --allowedTools вместе с командами тестов', () => {
    const a = claude.args({ prompt: 'x', systemPrompt: '', maxTurns: 5, mcp }, 'win32');
    expect(JSON.parse(a[a.indexOf('--mcp-config') + 1]!)).toEqual({ mcpServers: { team: mcp } });
    // серую зону решает политика оркестратора через approval_prompt; класс A — ещё и жёсткий запрет флагами
    expect(a.join(' ')).toContain('--permission-prompts host --permission-prompt-tool mcp__team__approval_prompt');
    expect(a).not.toContain('none');
    expect(a).toContain('Bash(git push:*)');
    expect(a).not.toContain('Bash(npm install:*)');
    expect(a).not.toContain('--settings'); // песочница — только в изоляции
    const sb = claude.args({ prompt: 'x', systemPrompt: '', maxTurns: 5, mcp, sandbox: { network: ['registry.npmjs.org'] } }, 'linux');
    expect(JSON.parse(sb[sb.indexOf('--settings') + 1]!)).toMatchObject({
      sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false, network: { allowedDomains: ['registry.npmjs.org'] }, filesystem: { denyRead: expect.arrayContaining(['~/.claude', '~/.codex']) } },
    });
    expect(a.filter((x) => x === '--allowedTools')).toHaveLength(1);
    const allowed = a.slice(a.indexOf('--allowedTools') + 1, a.indexOf('--max-turns'));
    expect(allowed).toContain('mcp__team');
    expect(allowed).toContain('Bash(npm test:*)');
    const ro = claude.args({ prompt: 'x', systemPrompt: '', maxTurns: 5, mcp, access: 'read' }, 'win32');
    expect(ro.slice(ro.indexOf('--allowedTools') + 1, ro.indexOf('--max-turns'))).toEqual(['Skill', 'TodoWrite', 'mcp__team']);
  });

  it('codex: mcp_servers.team как TOML, инструменты одобрены заранее, долгий тайм-аут', () => {
    const a = codex.args({ prompt: 'x', systemPrompt: '', maxTurns: 5, mcp }, 'linux');
    const c = a.filter((_, i) => a[i - 1] === '-c');
    expect(c).toContain(`mcp_servers.team.command=${JSON.stringify(mcp.command)}`);
    expect(c).toContain(`mcp_servers.team.args=${JSON.stringify(mcp.args)}`);
    expect(c).toContain(`mcp_servers.team.env={KITYZ_API="http://127.0.0.1:7420/", KITYZ_JOB_TOKEN="${'t'.repeat(40)}"}`);
    expect(c).toContain('mcp_servers.team.default_tools_approval_mode="approve"');
    expect(c).toContain('mcp_servers.team.tool_timeout_sec=1200');
    expect(a.at(-1)).toBe('-');
  });

  it('вызовы инструментов команды → «ждёт тебя» / сообщение (формат потока — как в записи разведки)', () => {
    const p = claude.parser('<cwd>');
    const use = (name: string, input: object) =>
      p.line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: name, name: `mcp__team__${name}`, input }] } });
    expect(use('ask_boss', { question: 'Какой API?' })).toEqual([{ type: 'waiting_for_user', question: 'Какой API?' }]);
    expect(use('request_approval', { action: 'git push', details: '...' })).toEqual([{ type: 'needs_approval', action: 'git push' }]);
    expect(use('send_message', { to: 'me', text: 'Готово' })).toEqual([{ type: 'message', text: 'Готово' }]);
    expect(p.line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'x', name: 'mcp__other__x', input: {} }] } })).toEqual([{ type: 'running', command: 'mcp__other__x' }]);

    const cx = codex.parser('<cwd>');
    const item = (server: string, tool: string, args: object) => cx.line({ type: 'item.started', item: { id: 'i', type: 'mcp_tool_call', server, tool, arguments: args, status: 'in_progress' } });
    expect(item('team', 'ask_boss', { question: 'Какой API?' })).toEqual([{ type: 'waiting_for_user', question: 'Какой API?' }]);
    expect(item('other', 'ping', {})).toEqual([{ type: 'running', command: 'other.ping' }]);
  });
});

describe('detectLimit', () => {
  const now = Date.parse('2026-09-30T12:00:00Z');
  it('узнаёт лимит и достаёт время сброса из разных форм', () => {
    expect(detectLimit('Claude AI usage limit reached|1790776200', now)).toEqual({ resetAt: '2026-09-30T13:50:00.000Z' });
    expect(detectLimit('rate limit, resets at 2026-09-30T15:00:00+02:00', now)).toEqual({ resetAt: '2026-09-30T13:00:00.000Z' });
    expect(detectLimit('{"error":"usage_limit_reached","resets_in_seconds":3600} usage limit', now)).toEqual({ resetAt: '2026-09-30T13:00:00.000Z' });
    expect(detectLimit("You've hit your usage limit. Try again in 1 hour 5 minutes.", now)).toEqual({ resetAt: '2026-09-30T13:05:00.000Z' });
    expect(detectLimit('5-hour limit reached ∙ resets 3pm', now)).toEqual({}); // лимит есть, время не разобрать
  });
  it('обычная ошибка — не лимит', () => {
    expect(detectLimit('API error 404: model not found', now)).toBeNull();
    expect(detectLimit('max turns reached (2)', now)).toBeNull();
  });
});

describe('codex', () => {
  it('успешный прогон: команды без обёртки shell, ответ, done', () => {
    const r = replay(codex, 'codex-success');
    expect(r.types).toEqual(['started', 'thinking', 'message', 'running', 'running', 'running', 'message', 'usage', 'done']);
    expect(find(r.events, 'usage')[0]).toEqual({ type: 'usage', input: 45712, output: 134, cacheRead: 42240 });
    expect(find(r.events, 'running').map((e) => e.command)).toContain('node --version');
    expect(r.outcome).toMatchObject({ status: 'done', summary: expect.stringMatching(/MEOW/) }); // developer_instructions дошли
    expect(r.outcome.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.turns).toBe(3);
  });

  it('apply_patch → editing с путём относительно worktree', () => {
    const r = replay(codex, 'codex-apply-patch');
    expect(find(r.events, 'editing').map((e) => e.path)).toEqual(['NOTES.md']);
    expect(r.outcome.status).toBe('done');
  });

  it('неизвестная модель → failed; сырой текст ошибки сохранён', () => {
    const r = replay(codex, 'codex-bad-model');
    expect(r.types.at(-1)).toBe('error');
    expect(r.outcome).toMatchObject({ status: 'failed', error: expect.stringMatching(/not supported when using Codex with a ChatGPT account/) });
    expect(r.outcome.error).toMatch(/Model metadata for `no-such-model` not found/); // некритичная ошибка тоже в итоге
  });

  it('turn.completed без usage — события usage нет', () => {
    const p = codex.parser('<cwd>');
    expect(p.line({ type: 'turn.completed' }).map((e) => e.type)).toEqual(['done']);
  });

  it('поток оборвался без turn.completed → failed', () => {
    const p = codex.parser('<cwd>');
    p.line({ type: 'thread.started', thread_id: 't' });
    expect(p.outcome(1)).toMatchObject({ status: 'failed', sessionId: 't', error: expect.stringMatching(/code 1/) });
  });

  it('unwrapShell снимает обёртку PowerShell и bash, остальное не трогает', () => {
    expect(unwrapShell(`"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command 'node --version'`)).toBe('node --version');
    expect(unwrapShell(`pwsh -NoProfile -Command "Get-ChildItem"`)).toBe('Get-ChildItem');
    expect(unwrapShell(`/bin/bash -lc 'npm test'`)).toBe('npm test');
    expect(unwrapShell(`bash -c "ls -la"`)).toBe('ls -la');
    expect(unwrapShell('git status')).toBe('git status');
  });

  it('аргументы: системный промпт как TOML-строка, песочница Windows только на win32', () => {
    const sys = 'Line "one"\nLine \\two\\ — ok';
    const win = codex.args({ prompt: 'x', systemPrompt: sys, maxTurns: 5, model: 'gpt-x' }, 'win32');
    const di = win.find((a) => a.startsWith('developer_instructions='))!;
    expect(JSON.parse(di.slice('developer_instructions='.length))).toBe(sys);
    expect(win).toContain('windows.sandbox="unelevated"');
    expect(win).toEqual(expect.arrayContaining(['exec', '--skip-git-repo-check', '--json', '--ignore-user-config', '-s', 'workspace-write', '-m', 'gpt-x']));
    // под учёткой владельца — без его скиллов и плагинов; субагенты (multi_agent) выключены всегда
    expect(win.join(' ')).toContain('--disable apps --disable hooks');
    expect(win.join(' ')).toContain('--disable multi_agent');
    expect(win.join(' ')).toContain('--disable plugins --disable remote_plugin --disable skill_search');
    expect(win).toContain('skills.include_instructions=false');
    expect(win.join(' ')).not.toContain('model_reasoning_effort');
    // усилие: у codex нет max — самое высокое xhigh
    expect(codex.args({ prompt: 'x', systemPrompt: '', maxTurns: 5, effort: 'max' }, 'linux')).toContain('model_reasoning_effort="xhigh"');
    expect(codex.args({ prompt: 'x', systemPrompt: '', maxTurns: 5, effort: 'low' }, 'linux')).toContain('model_reasoning_effort="low"');
    expect(win[0]).toBe('exec'); // без web — без --search
    // отдельная учётка агентов: её скиллы и плагины; веб — флагом до подкоманды
    const ext = codex.args({ prompt: 'x', systemPrompt: '', maxTurns: 5, extensions: true, web: true }, 'linux');
    expect(ext.slice(0, 2)).toEqual(['--search', 'exec']);
    expect(ext.join(' ')).not.toMatch(/--disable plugins|skills\.include_instructions/);
    expect(win.at(-1)).toBe('-'); // промпт — через stdin

    const ro = codex.args({ prompt: 'x', systemPrompt: '', maxTurns: 5, access: 'read' }, 'linux');
    expect(ro.slice(ro.indexOf('-s'), ro.indexOf('-s') + 2)).toEqual(['-s', 'read-only']);

    const linux = codex.args({ prompt: 'x', systemPrompt: '', maxTurns: 5 }, 'linux');
    expect(linux.join(' ')).not.toMatch(/windows\.sandbox|developer_instructions|-m /);
  });
});

// Снимок, снятый до режимов сессии: без mode аргументы агентов не меняются ни на байт.
describe('аргументы агентов без mode', () => {
  const base = { prompt: 'x', systemPrompt: 'Sys', maxTurns: 5 };
  const mcp = { command: '/n', args: ['/m'], env: { T: 't' } };
  const DISALLOWED = ['Bash(git push:*)', 'Bash(git remote:*)', 'Bash(curl:*)', 'Bash(wget:*)', 'Bash(Invoke-WebRequest:*)', 'Bash(Invoke-RestMethod:*)', 'Bash(iwr:*)', 'Bash(irm:*)', 'Bash(npx -y:*)', 'Bash(ssh:*)', 'Bash(scp:*)', 'Bash(sudo:*)', 'Bash(git config:*)'];
  const ALLOWED = ['Bash(npm test:*)', 'Bash(npm run test:*)', 'Bash(npm run build:*)', 'Bash(npm run lint:*)', 'Bash(npm run typecheck:*)', 'Bash(npm run check:*)', 'Bash(node --test:*)', 'Bash(npx vitest:*)', 'Bash(npx tsc:*)'];
  const TOOLS = 'Read,Glob,Grep,Edit,Write,NotebookEdit,Bash,WebSearch,WebFetch,Skill,TodoWrite';
  const DISABLED = ['--disable', 'apps', '--disable', 'hooks', '--disable', 'tool_suggest', '--disable', 'image_generation', '--disable', 'browser_use', '--disable', 'computer_use', '--disable', 'multi_agent', '--disable', 'plugins', '--disable', 'remote_plugin', '--disable', 'skill_search', '-c', 'skills.include_instructions=false'];

  it('claude', () => {
    const head = ['-p', '--output-format', 'stream-json', '--verbose', '--setting-sources', '', '--strict-mcp-config'];
    expect(claude.args({ ...base, model: 'm', effort: 'high' }, 'linux')).toEqual([
      ...head, '--permission-prompts', 'none', '--permission-mode', 'acceptEdits', '--tools', TOOLS, '--disallowedTools', ...DISALLOWED,
      '--allowedTools', ...ALLOWED, 'Skill', 'TodoWrite', '--max-turns', '5', '--append-system-prompt', 'Sys', '--model', 'm', '--effort', 'high',
    ]);
    expect(claude.args({ ...base, mcp, sandbox: { network: ['a.dev'] }, addDirs: ['/att'] }, 'linux')).toEqual([
      ...head, '--mcp-config', '{"mcpServers":{"team":{"command":"/n","args":["/m"],"env":{"T":"t"}}}}',
      '--settings', '{"sandbox":{"enabled":true,"failIfUnavailable":true,"autoAllowBashIfSandboxed":false,"allowUnsandboxedCommands":false,"network":{"allowedDomains":["a.dev"],"allowLocalBinding":false},"filesystem":{"denyRead":["~/.claude","~/.claude.json","~/.codex","~/runs","/opt/kityz"]}}}',
      '--permission-prompts', 'host', '--permission-prompt-tool', 'mcp__team__approval_prompt', '--permission-mode', 'acceptEdits', '--tools', TOOLS, '--disallowedTools', ...DISALLOWED,
      '--allowedTools', ...ALLOWED, 'Skill', 'TodoWrite', 'mcp__team', '--add-dir', '/att', '--max-turns', '5', '--append-system-prompt', 'Sys',
    ]);
    expect(claude.args({ ...base, access: 'read', resume: 's1' }, 'linux')).toEqual([
      ...head, '--permission-prompts', 'none', '--restricted', '--tools', 'Read,Glob,Grep,WebSearch,WebFetch,Skill,TodoWrite',
      '--allowedTools', 'Skill', 'TodoWrite', '--max-turns', '5', '--resume', 's1', '--append-system-prompt', 'Sys',
    ]);
  });

  it('codex: команда прежняя, без bwrap', () => {
    expect(codex.args({ ...base, web: true, mcp }, 'linux')).toEqual([
      '--search', 'exec', '--skip-git-repo-check', '--json', '--ignore-user-config', ...DISABLED, '-s', 'workspace-write', '-c', 'developer_instructions="Sys"',
      '-c', 'mcp_servers.team.command="/n"', '-c', 'mcp_servers.team.args=["/m"]', '-c', 'mcp_servers.team.env={T="t"}', '-c', 'mcp_servers.team.default_tools_approval_mode="approve"', '-c', 'mcp_servers.team.tool_timeout_sec=1200', '-',
    ]);
    expect(codex.args({ ...base, access: 'read', resume: 's1' }, 'linux')).toEqual([
      'exec', '--skip-git-repo-check', 'resume', '--json', '--ignore-user-config', ...DISABLED, '-c', 'sandbox_mode="read-only"', '-c', 'developer_instructions="Sys"', 's1', '-',
    ]);
    expect(codex.launcher?.(base)).toBeUndefined();
  });
});

describe('запуск агента в bwrap', () => {
  const req = { prompt: 'x', systemPrompt: '', maxTurns: 5, bwrap: true, cwd: '/w/t1', protect: { denyRead: [], denyWrite: ['/repo/.git'] } };
  const home = os.homedir();
  const mounts = (a: string[]) => a.slice(0, a.indexOf('--')).join(' ');

  it('codex: только свой вход, runner.env закрыт, общая папка git на чтение', () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const a = codex.args(req, 'linux');
    expect(codex.launcher?.(req)).toBe('bwrap');
    expect(a[a.indexOf('--') + 1]).toBe('codex');
    expect(mounts(a)).toContain(`--bind ${home}/.codex ${home}/.codex`);
    expect(mounts(a)).not.toContain('.claude');
    expect(mounts(a)).toContain('--ro-bind /dev/null /etc/kityz/runner.env');
    expect(mounts(a)).toContain('--bind /w/t1 /w/t1');
    expect(mounts(a)).toContain('--ro-bind /repo/.git /repo/.git');
    vi.restoreAllMocks();
  });

  it('claude: только свой вход, runner.env закрыт, при чтении папка на чтение', () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const a = claude.args({ ...req, access: 'read' }, 'linux');
    expect(claude.launcher?.(req)).toBe('bwrap');
    expect(a[a.indexOf('--') + 1]).toBe('claude');
    expect(mounts(a)).toContain(`--bind ${home}/.claude ${home}/.claude`);
    expect(mounts(a)).toContain(`--bind-try ${home}/.claude.json ${home}/.claude.json`);
    expect(mounts(a)).not.toContain('.codex');
    expect(mounts(a)).toContain('--ro-bind /dev/null /etc/kityz/runner.env');
    expect(mounts(a)).toContain('--ro-bind /w/t1 /w/t1');
    vi.restoreAllMocks();
  });

  it('claude в сессии обёртку не получает', () => {
    expect(claude.launcher?.({ ...req, mode: 'edit' })).toBeUndefined();
    expect(claude.args({ ...req, mode: 'edit' }, 'linux')[0]).toBe('-p');
  });

  it('bwrap не найден: запуск падает с понятной ошибкой', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bwrap-'));
    const PATH = process.env.PATH;
    process.env.PATH = dir;
    try {
      const out = await runEngine({ ...req, engine: 'claude', cwd: dir, signal: new AbortController().signal, logDir: path.join(dir, 'log'), onEvent: () => {} });
      expect(out.status).toBe('failed');
      expect(out.error).toMatch(/cannot start bwrap, the sandbox this run requires/);
    } finally {
      process.env.PATH = PATH;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('режимы сессии', () => {
  const req = { prompt: 'x', systemPrompt: '', maxTurns: 5 };
  const mcp = { command: '/n', args: ['/m'], env: {} };
  const protect = { denyRead: ['/srv/app/.env'], denyWrite: ['/srv/app/.git/config', '/srv/app/.git/hooks'] };
  const ASK = ['Bash(rm:*)', 'Bash(rmdir:*)', 'Bash(mv:*)'];
  const DENY_PATHS = ['Read(//srv/app/.env)', 'Edit(//srv/app/.git/config)', 'Edit(//srv/app/.git/hooks)'];
  const CREDENTIAL_DIRS = ['~/.ssh', '~/.config/gh', '~/.config/git', '~/.aws', '~/.gnupg', '~/.claude', '~/.codex'];
  const CREDENTIAL_FILES = ['~/.git-credentials', '~/.netrc', '~/.npmrc', '~/.claude.json'];
  const CREDENTIAL_RULES = [...CREDENTIAL_DIRS.flatMap((d) => [`Read(${d})`, `Read(${d}/**)`]), ...CREDENTIAL_FILES.map((f) => `Read(${f})`), 'Read(//etc/kityz/runner.env)'];
  const flag = (a: string[], f: string) => a[a.indexOf(f) + 1]!;
  const list = (a: string[], f: string) => {
    const from = a.indexOf(f) + 1;
    return a.slice(from, a.findIndex((x, i) => i >= from && x.startsWith('--')));
  };
  const settings = (a: string[]) => JSON.parse(flag(a, '--settings')) as { permissions: { ask: string[] }; sandbox: { failIfUnavailable: boolean; filesystem: { denyRead: string[]; denyWrite: string[] } } };
  afterEach(() => vi.restoreAllMocks());

  it('claude ask: default, инструмент одобрения, правила ask ровно для rm, rmdir, mv, без ALLOWED_COMMANDS', () => {
    const a = claude.args({ ...req, mode: 'ask', protect, mcp }, 'linux');
    expect(flag(a, '--permission-mode')).toBe('default');
    expect(settings(a).permissions.ask).toEqual(ASK);
    expect(list(a, '--allowedTools')).toEqual(['Skill', 'TodoWrite', 'mcp__team']);
    expect(flag(a, '--permission-prompt-tool')).toBe('mcp__team__approval_prompt');
    expect(list(a, '--disallowedTools')).toEqual(expect.arrayContaining(['Bash(git push:*)', ...DENY_PATHS]));
  });

  it('claude edit: acceptEdits, правила ask, без ALLOWED_COMMANDS', () => {
    const a = claude.args({ ...req, mode: 'edit', protect, mcp }, 'linux');
    expect(flag(a, '--permission-mode')).toBe('acceptEdits');
    expect(settings(a).permissions.ask).toEqual(ASK);
    expect(a).not.toContain('Bash(npm test:*)');
  });

  it('claude plan с protect: --restricted, READONLY_TOOLS, запреты Read по путям секретов, без MCP', () => {
    const a = claude.args({ ...req, mode: 'plan', protect, mcp }, 'linux');
    expect(a).toContain('--restricted');
    expect(flag(a, '--tools')).toBe('Read,Glob,Grep,WebSearch,WebFetch,Skill,TodoWrite');
    expect(list(a, '--disallowedTools')).toEqual([...DENY_PATHS, ...CREDENTIAL_RULES]);
    expect(a).not.toContain('--mcp-config');
    expect(a).not.toContain('--permission-prompt-tool');
  });

  it('claude: песочница, правила ask и protect — ровно один --settings с denyRead и denyWrite', () => {
    const a = claude.args({ ...req, mode: 'edit', protect, mcp, sandbox: { network: [] } }, 'linux');
    expect(a.filter((x) => x === '--settings')).toHaveLength(1);
    const s = settings(a);
    expect(s.permissions.ask).toEqual(ASK);
    expect(s.sandbox.failIfUnavailable).toBe(true);
    expect(s.sandbox.filesystem.denyRead).toEqual(expect.arrayContaining(['~/.codex', '/srv/app/.env']));
    expect(s.sandbox.filesystem.denyWrite).toEqual(protect.denyWrite);
  });

  it('claude в сессии: учётки раннера закрыты правилами Read и песочницей — с папкой, без неё и в plan', () => {
    for (const r of [{ mode: 'edit', protect }, { mode: 'ask' }, { mode: 'plan', protect }, { mode: 'plan' }] as const) {
      const a = claude.args({ ...req, ...r, sandbox: { network: [] } }, 'linux');
      expect(list(a, '--disallowedTools')).toEqual(expect.arrayContaining(CREDENTIAL_RULES));
      const denyRead = settings(a).sandbox.filesystem.denyRead;
      expect(denyRead).toEqual(expect.arrayContaining([...CREDENTIAL_DIRS, ...CREDENTIAL_FILES, '/etc/kityz/runner.env', '~/runs', '/opt/kityz']));
      expect(new Set(denyRead).size).toBe(denyRead.length);
    }
  });

  it('claude без режима: учётки сессии в аргументы агента не попадают', () => {
    const a = claude.args({ ...req, sandbox: { network: [] } }, 'linux');
    expect(a.join(' ')).not.toContain('.ssh');
    expect(a.join(' ')).not.toContain('runner.env');
  });

  it('claude без папки: только чтение, WebFetch и WebSearch разрешены, MCP нет', () => {
    const a = claude.args({ ...req, mode: 'ask', mcp }, 'linux');
    expect(a).toContain('--restricted');
    expect(list(a, '--allowedTools')).toEqual(['Skill', 'TodoWrite', 'WebFetch', 'WebSearch']);
    expect(a).not.toContain('--mcp-config');
    expect(flag(a, '--permission-prompts')).toBe('none');
  });

  it('codex: plan — read-only, ask и edit — workspace-write', () => {
    const sandbox = (mode: 'ask' | 'edit' | 'plan') => flag(codex.args({ ...req, mode, protect, cwd: '/srv/app' }, 'linux'), '-s');
    expect(sandbox('plan')).toBe('read-only');
    expect(sandbox('ask')).toBe('workspace-write');
    expect(sandbox('edit')).toBe('workspace-write');
  });

  it('codex в сессии с папкой: bwrap с монтированиями KTD4 по порядку, затем -- и codex exec, без --search', () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const home = os.homedir();
    const a = codex.args({ ...req, mode: 'edit', protect, cwd: '/srv/app', web: true, addDirs: ['/att'] }, 'linux');
    expect(codex.launcher?.({ ...req, mode: 'edit' })).toBe('bwrap');
    expect(a.slice(0, a.indexOf('--'))).toEqual([
      '--unshare-pid',
      '--ro-bind', '/', '/',
      '--dev', '/dev',
      '--proc', '/proc',
      '--tmpfs', home,
      '--bind', `${home}/.codex`, `${home}/.codex`,
      '--ro-bind-try', `${home}/.gitconfig`, `${home}/.gitconfig`,
      '--ro-bind-try', `${home}/.local`, `${home}/.local`,
      '--tmpfs', '/tmp',
      '--bind', '/srv/app', '/srv/app',
      '--ro-bind', '/att', '/att',
      '--ro-bind', '/srv/app/.git/config', '/srv/app/.git/config',
      '--ro-bind', '/srv/app/.git/hooks', '/srv/app/.git/hooks',
      '--ro-bind', '/dev/null', '/srv/app/.env',
      '--ro-bind', '/dev/null', '/etc/kityz/runner.env',
    ]);
    expect(a.slice(a.indexOf('--') + 1, a.indexOf('--') + 3)).toEqual(['codex', 'exec']);
    expect(a).not.toContain('--search');
    expect(a.at(-1)).toBe('-');
  });

  it('codex plan: папка только на чтение, но видна поверх tmpfs домашней папки', () => {
    const a = codex.args({ ...req, mode: 'plan', protect, cwd: '/home/u/app' }, 'linux');
    expect(a.join(' ')).toContain('--ro-bind /home/u/app /home/u/app');
    expect(a.join(' ')).not.toContain('--bind /home/u/app');
  });

  it('codex без папки: scratch из домашней папки виден и только читается, read-only, runner.env подменяется только если есть', () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    const scratch = `${os.homedir()}/.kityz/scratch/j1`;
    const a = codex.args({ ...req, mode: 'ask', cwd: scratch, web: true }, 'linux');
    expect(a.join(' ')).toContain(`--ro-bind ${scratch} ${scratch}`);
    expect(flag(a, '-s')).toBe('read-only');
    expect(a).toContain('--search'); // запрет только у сессии с папкой
    expect(a).not.toContain('/etc/kityz/runner.env');
  });

  it('job.start: workdir folder требует repoPath, mode необязателен', () => {
    const start = { type: 'job.start', jobId: 'j1', taskId: 't1', engine: 'claude', workdir: 'folder', prompt: 'x', systemPrompt: '', maxTurns: 1 };
    expect(parseOrchestratorMessage(JSON.stringify(start)).ok).toBe(false);
    expect(parseOrchestratorMessage(JSON.stringify({ ...start, repoPath: '/srv/app' })).ok).toBe(true);
    expect(parseOrchestratorMessage(JSON.stringify({ ...start, repoPath: '/srv/app', mode: 'plan' })).ok).toBe(true);
    expect(parseOrchestratorMessage(JSON.stringify({ ...start, repoPath: '/srv/app', mode: 'yolo' })).ok).toBe(false);
  });
});
