// npm run dev — оркестратор, раннер и web вместе, вывод с префиксами. Ctrl+C останавливает всё.
import { execFile, spawn } from 'node:child_process';

const APPS = [
  ['orch', 'dev:orchestrator'],
  ['runner', 'dev:runner'], // раннер сам переподключится, если поднимется раньше оркестратора
  ['web', 'dev:web'],
];

const procs = APPS.map(([name, script]) => {
  const p = spawn('npm', ['run', script, '--silent'], { shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const s of [p.stdout, p.stderr])
    s.on('data', (d) => {
      for (const line of d.toString().split(/\r?\n/)) if (line.trim()) console.log(`[${name.padEnd(6)}] ${line}`);
    });
  p.on('exit', (code) => console.log(`[${name.padEnd(6)}] exited with ${code}`));
  return p;
});

const stop = () => {
  for (const p of procs) {
    if (process.platform === 'win32') execFile('taskkill', ['/pid', String(p.pid), '/T', '/F'], () => {});
    else p.kill('SIGTERM');
  }
  setTimeout(() => process.exit(0), 500);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
console.log('web: http://127.0.0.1:5173');
