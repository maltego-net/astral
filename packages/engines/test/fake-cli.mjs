// Поддельный CLI движка для тестов: проигрывает записанный вывод построчно.
// argv: <fixture.jsonl> <задержка между строками, мс> <код выхода> ...аргументы движка (игнорируются)
// env: FAKE_CLI_DUMP=<файл> — записать туда аргументы, stdin, рабочую папку и имена переменных окружения;
//      FAKE_CLI_STDERR=<текст> — вывести в stderr;
//      FAKE_CLI_CHILD=1 — запустить долгоживущий дочерний процесс (как shell у настоящего CLI), его pid — в дамп;
//      FAKE_CLI_WRITE=<имя файла> — «поработать»: дописать строку в файл в рабочей папке;
//      FAKE_CLI_RESUME_FAIL=1 — при resume (`--resume` / `exec resume`) упасть сразу, как CLI без такой сессии.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const [fixture, delay = '0', code = '0', ...engineArgs] = process.argv.slice(2);
let stdin = '';
process.stdin.on('data', (d) => (stdin += d));
await new Promise((r) => process.stdin.on('end', r));

const child = process.env.FAKE_CLI_CHILD ? spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }) : undefined;

if (process.env.FAKE_CLI_DUMP) {
  fs.writeFileSync(process.env.FAKE_CLI_DUMP, JSON.stringify({ args: engineArgs, stdin, cwd: process.cwd(), env: Object.keys(process.env), childPid: child?.pid }));
}
if (process.env.FAKE_CLI_STDERR) process.stderr.write(process.env.FAKE_CLI_STDERR);
if (process.env.FAKE_CLI_RESUME_FAIL && (engineArgs.includes('--resume') || engineArgs[1] === 'resume')) {
  process.stderr.write('No conversation found with that session ID\n');
  process.exitCode = 1;
} else {
  if (process.env.FAKE_CLI_WRITE) fs.appendFileSync(process.env.FAKE_CLI_WRITE, 'work of the agent\n');
  for (const line of fs.readFileSync(fixture, 'utf8').split('\n').filter(Boolean)) {
    process.stdout.write(`${line}\n`);
    if (+delay) await new Promise((r) => setTimeout(r, +delay));
  }
  // не process.exit(): на Windows запись в pipe асинхронная, вывод мог бы потеряться
  process.exitCode = +code;
}
child?.kill();
