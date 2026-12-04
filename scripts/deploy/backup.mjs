// Бэкап SQLite на сервере (5.0): VACUUM INTO <data>/backups/kityz-YYYY-MM-DD.db, старше 14 дней — удаляются.
// Запуск (systemd kityz-backup.service, пользователь kityz): node scripts/deploy/backup.mjs /var/lib/kityz [файл базы, по умолчанию <dir>/kityz.db]
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const dir = process.argv[2];
if (!dir) throw new Error('usage: node backup.mjs <data dir>');
const out = path.join(dir, 'backups');
fs.mkdirSync(out, { recursive: true });
const file = path.join(out, `kityz-${new Date().toISOString().slice(0, 10)}.db`);
fs.rmSync(file, { force: true });
new DatabaseSync(process.argv[3] ?? path.join(dir, 'kityz.db')).exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
for (const f of fs.readdirSync(out))
  if (/^kityz-.*\.db$/.test(f) && Date.now() - fs.statSync(path.join(out, f)).mtimeMs > 14 * 86_400_000) fs.rmSync(path.join(out, f));
console.log(`backup: ${file}`);
