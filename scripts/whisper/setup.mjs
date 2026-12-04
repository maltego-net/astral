// Установка whisper.cpp для голоса (6.1): закреплённый релиз и модель из manifest.json, проверка sha256 — несовпадение = стоп.
// Windows (ПК):  node scripts/whisper/setup.mjs [small|medium-q5_0|medium|base]
// Сервер:        sudo -u crew node /srv/kityz/scripts/whisper/setup.mjs base   (пользователь раннера), потом перезапуск раннера
// Кладёт в %LOCALAPPDATA%\kityz\whisper или ~/.local/share/kityz/whisper. В репо бинарники и модели не попадают.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const manifest = JSON.parse(fs.readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'));
const model = process.argv[2] ?? (process.platform === 'win32' ? 'small' : 'base');
const plat = process.platform === 'win32' ? 'win32' : 'linux';
if (!manifest.models[model]) throw new Error(`unknown model ${model}: ${Object.keys(manifest.models).join(', ')}`);
const dest = process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA ?? os.homedir(), 'kityz', 'whisper') : path.join(os.homedir(), '.local', 'share', 'kityz', 'whisper');
fs.mkdirSync(dest, { recursive: true, mode: 0o700 });

async function get(item, file) {
  if (fs.existsSync(file) && sha(file) === item.sha256) return console.log(`ok (cached) ${path.basename(file)}`);
  console.log(`downloading ${item.url}`);
  const res = await fetch(item.url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${item.url}`);
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  const got = sha(file);
  if (got !== item.sha256) {
    fs.rmSync(file, { force: true });
    throw new Error(`sha256 mismatch for ${path.basename(file)}: expected ${item.sha256}, got ${got} — stopped`);
  }
  console.log(`ok ${path.basename(file)} (sha256 verified)`);
}
const sha = (f) => createHash('sha256').update(fs.readFileSync(f)).digest('hex');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kityz-whisper-'));
try {
  const archive = path.join(tmp, path.basename(manifest.binaries[plat].url));
  await get(manifest.binaries[plat], archive);
  const out = path.join(tmp, 'x');
  fs.mkdirSync(out);
  execFileSync('tar', ['-xf', archive, '-C', out]); // bsdtar в Windows 10+ распаковывает и zip
  const exe = plat === 'win32' ? 'whisper-cli.exe' : 'whisper-cli';
  const found = (fs.readdirSync(out, { recursive: true })).map(String).find((f) => path.basename(f) === exe);
  if (!found) throw new Error(`${exe} not found in the release archive`);
  // бинарник и его библиотеки (dll / so) — рядом друг с другом
  const from = path.dirname(path.join(out, found));
  for (const f of fs.readdirSync(from)) if (f === exe || /\.(dll|so(\.\d+)*)$/.test(f)) fs.copyFileSync(path.join(from, f), path.join(dest, f));
  const libDir = path.join(out, path.dirname(found), '..', 'lib');
  if (fs.existsSync(libDir)) for (const f of fs.readdirSync(libDir)) if (/\.so(\.\d+)*$/.test(f)) fs.copyFileSync(path.join(libDir, f), path.join(dest, f));
  if (plat === 'linux') fs.chmodSync(path.join(dest, exe), 0o755);
  await get(manifest.models[model], path.join(dest, `ggml-${model}.bin`));
  console.log(`whisper ${manifest.release} + ${model} → ${dest}\nRestart the runner: it announces voice on connect.`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
