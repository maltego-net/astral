// Поддельный wsl.exe для тестов: `-d <distro> -u <user> --cd ~ -- <cmd…>` → выполняет cmd локально.
//   node /opt/kityz/exec.mjs → node $FAKE_EXEC (сценарий исполнителя);  cat/tee /opt/kityz/* → файлы в $FAKE_OPT.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const cmd = argv.slice(argv.indexOf('--') + 1);
fs.appendFileSync(process.env.FAKE_WSL_LOG ?? path.join(process.env.FAKE_OPT ?? '.', 'wsl.log'), `${JSON.stringify(argv)}\n`);
const opt = (p) => path.join(process.env.FAKE_OPT, path.basename(p));

if (cmd[0] === 'cat' && cmd[1]?.startsWith('/opt/kityz/')) {
  if (!fs.existsSync(opt(cmd[1]))) process.exit(1);
  process.stdout.write(fs.readFileSync(opt(cmd[1])));
} else if (cmd[0] === 'sh' && cmd[2]?.includes('kityz-in')) {
  // подготовка kityz-in и /var/lib/kityz/attachments — в тестах нечего готовить
} else if (cmd[0] === 'tee' && cmd[1]?.startsWith('/opt/kityz/')) {
  const chunks = [];
  process.stdin.on('data', (c) => chunks.push(c));
  process.stdin.on('end', () => fs.writeFileSync(opt(cmd[1]), Buffer.concat(chunks)));
} else {
  const [file, ...args] = cmd[0] === 'node' && cmd[1] === '/opt/kityz/exec.mjs' ? [process.execPath, process.env.FAKE_EXEC] : cmd;
  const p = spawn(file, args, { stdio: 'inherit' });
  p.on('close', (code) => process.exit(code ?? 1));
}
