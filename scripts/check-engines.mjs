// Проверка движков: оба CLI (claude, codex) отвечают без интерактива.
// Запуск: node scripts/check-engines.mjs   (ПК и сервер одинаково)
// Код выхода 0 — оба движка ответили, 1 — хотя бы один нет.
import { spawnSync } from 'node:child_process';

const PROMPT = 'Reply with exactly: pong';
const engines = {
  claude: ['-p', PROMPT],
  codex: ['exec', '--skip-git-repo-check', PROMPT],
};

let ok = true;
for (const [cmd, args] of Object.entries(engines)) {
  const t = Date.now();
  // ponytail: без shell, поэтому .cmd-обёртки npm на Windows не найдутся; здесь оба CLI — .exe
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 180_000, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  const pass = r.status === 0 && /pong/i.test(out);
  const secs = ((Date.now() - t) / 1000).toFixed(1);
  console.log(`${pass ? 'OK  ' : 'FAIL'} ${cmd.padEnd(6)} ${secs}s`);
  if (!pass) {
    ok = false;
    console.log(r.error ? `     ${r.error.message}` : out.trim().split('\n').slice(-5).map((l) => '     ' + l).join('\n'));
  }
}
process.exit(ok ? 0 : 1);
