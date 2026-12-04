// Поддельный раннер: подключается к оркестратору, шлёт hello, отвечает на ping, «выполняет» запуски за пару секунд.
// Запуск из корня: npm run fake-runner [-- --limit claude --reset-in 2m]
//   --limit claude[,codex]  запуски на этих движках сразу заканчиваются limit (проверка очереди и экрана «Лимиты»)
//   --reset-in 2m           когда «сбросится» лимит (s / m / h), по умолчанию 2m
// Env: MACHINE_ID (home-pc), RUNNER_TOKEN (или берётся из RUNNER_TOKENS[MACHINE_ID]), ORCHESTRATOR_URL.
import { parseArgs } from 'node:util';
import os from 'node:os';
import WebSocket from 'ws';
import { PROTOCOL_VERSION, RunnerCloseCode, parseOrchestratorMessage } from '@kityz/core';

const machineId = process.env.MACHINE_ID ?? 'home-pc';
const { values: flags } = parseArgs({ options: { limit: { type: 'string', default: '' }, 'reset-in': { type: 'string', default: '2m' } } });
const limited = new Set(flags.limit.split(',').filter(Boolean));
const unit = { s: 1_000, m: 60_000, h: 3_600_000 } as const;
const resetMatch = /^(\d+)([smh])$/.exec(flags['reset-in']);
if (!resetMatch) {
  console.error('--reset-in must look like 90s, 2m or 1h');
  process.exit(1);
}
const resetMs = Number(resetMatch[1]) * unit[resetMatch[2] as keyof typeof unit];
function tokenFromEnv(): string | undefined {
  if (process.env.RUNNER_TOKEN) return process.env.RUNNER_TOKEN;
  try {
    return (JSON.parse(process.env.RUNNER_TOKENS ?? '{}') as Record<string, string>)[machineId];
  } catch {
    // значение не печатаем: там токены
    console.error(`RUNNER_TOKENS is not valid JSON; keep it in single quotes in .env: RUNNER_TOKENS='{"home-pc":"..."}'`);
    process.exit(1);
  }
}
const token = tokenFromEnv();
const url = process.env.ORCHESTRATOR_URL ?? `ws://${process.env.HOST ?? '127.0.0.1'}:${process.env.PORT ?? 7420}/runner`;

if (!token) {
  console.error(`no token for ${machineId}: set RUNNER_TOKEN or RUNNER_TOKENS in .env`);
  process.exit(1);
}

const closeNames = Object.fromEntries(Object.entries(RunnerCloseCode).map(([k, v]) => [v, k]));
const log = (msg: string) => console.log(`${new Date().toLocaleTimeString()} [fake-runner ${machineId}] ${msg}`);

const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });

ws.on('open', () => {
  log(`connected to ${url}, sending hello`);
  ws.send(
    JSON.stringify({
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      machineId,
      name: `Fake runner on ${os.hostname()}`,
      platform: process.platform,
      roots: [process.cwd()],
      engines: ['claude', 'codex'],
    }),
  );
});

ws.on('message', (data) => {
  const r = parseOrchestratorMessage(data.toString());
  if (!r.ok) return log(`invalid frame from orchestrator: ${r.error}`);
  const m = r.value;
  if (m.type === 'welcome') log(`welcome, protocol ${m.protocol}`);
  else if (m.type === 'ping') {
    ws.send(JSON.stringify({ type: 'pong', nonce: m.nonce }));
    log('ping → pong');
  } else if (m.type === 'job.start') {
    const send = (x: object) => ws.send(JSON.stringify(x));
    const at = () => new Date().toISOString();
    if (limited.has(m.engine)) {
      const resetAt = new Date(Date.now() + resetMs).toISOString();
      send({ type: 'job.event', jobId: m.jobId, seq: 0, at: at(), event: { type: 'limit_reached', resetAt } });
      send({ type: 'job.finished', jobId: m.jobId, status: 'limit', resetAt, error: `fake limit on ${m.engine}` });
      return log(`job ${m.jobId} on ${m.engine} → limit until ${resetAt}`);
    }
    log(`job ${m.jobId} on ${m.engine}: working 3 s`);
    send({ type: 'job.event', jobId: m.jobId, seq: 0, at: at(), event: { type: 'thinking' } });
    setTimeout(() => {
      send({ type: 'job.event', jobId: m.jobId, seq: 1, at: at(), event: { type: 'done', summary: 'fake work done' } });
      send({ type: 'job.finished', jobId: m.jobId, status: 'done', summary: 'fake work done' });
    }, 3_000);
  } else if (m.type === 'job.cancel') {
    ws.send(JSON.stringify({ type: 'job.finished', jobId: m.jobId, status: 'cancelled' }));
    log(`job ${m.jobId} cancelled`);
  } else log(`${m.type} (fake runner ignores it)`);
});

ws.on('unexpected-response', (_req, res) => {
  log(`rejected: HTTP ${res.statusCode}`);
  process.exit(1);
});
ws.on('close', (code, reason) => {
  log(`closed: ${code} ${closeNames[code] ?? ''} ${reason.toString()}`);
  process.exit(code === 1000 ? 0 : 1);
});
ws.on('error', (err) => log(`error: ${err.message}`));
process.on('SIGINT', () => ws.close(1000, 'bye'));
