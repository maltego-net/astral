// Бэкап вне сервера: свежий снимок базы (VACUUM INTO) → gzip → age на публичный ключ владельца → stdout.
// Зовёт его GitHub Actions по SSH (принудительная команда пользователя kityz-offsite, см. offsite-setup.sh):
// в сеть уходит только шифротекст, ключ расшифровки есть только у владельца. Без аргументов — как в offsite-setup.sh.
// node scripts/deploy/offsite.mjs [data dir=/var/lib/kityz] [файл с публичным ключом age=/etc/kityz/offsite.age-recipient]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createGzip } from 'node:zlib';

const dir = process.argv[2] ?? '/var/lib/kityz';
const recipient = fs.readFileSync(process.argv[3] ?? '/etc/kityz/offsite.age-recipient', 'utf8').trim();
if (!/^age1[0-9a-z]{58}$/.test(recipient)) throw new Error('offsite: the recipient file must hold one age public key (age1…)');
const tmp = path.join(dir, 'backups', `offsite-${process.pid}.db`);
fs.mkdirSync(path.dirname(tmp), { recursive: true });
try {
  new DatabaseSync(path.join(dir, 'kityz.db')).exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
  const age = spawn('age', ['-r', recipient], { stdio: ['pipe', 'inherit', 'inherit'] });
  fs.createReadStream(tmp).pipe(createGzip({ level: 9 })).pipe(age.stdin);
  const code = await new Promise((resolve) => age.on('close', resolve));
  if (code !== 0) throw new Error(`offsite: age exited with ${code}`);
} finally {
  fs.rmSync(tmp, { force: true });
}
