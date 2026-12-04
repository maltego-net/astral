// kityz-recv (шаг 4.6): доверенный приёмник вложений в дистрибутиве. Запускается от kityz-in (системный, nologin),
// пишет только в /var/lib/kityz/attachments/<taskId>/ — каталог не принадлежит agent ни на одном уровне,
// поэтому агент не может ни переписать файл, ни подменить каталог symlink'ом. Без зависимостей: собирается в один .mjs.
//   kityz-recv <taskId> <name> <sha256> <size>   байты — в stdin; итог — JSON в stdout
//   kityz-recv --has <taskId> <name> <sha256>     код 0 — уже лежит с этим sha256, 3 — нет
//   kityz-recv --mkdir <taskId>                   каталог задачи (для --add-dir до первого файла)
//   kityz-recv --remove <taskId>                  уборка вместе с рабочей копией задачи
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const RECV_ROOT = '/var/lib/kityz/attachments';
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const NAME = /^[\p{L}\p{N}\p{M}_.\- ()]{1,100}$/u;
const SHA = /^[0-9a-f]{64}$/;
const MAX = 25 * 1024 * 1024;

export class RecvError extends Error {}
const bad = (m: string): never => {
  throw new RecvError(m);
};

/** Каждый компонент пути от корня ФС: не symlink, владелец root или мы. */
function checkChain(target: string) {
  const uid = process.getuid?.();
  const { root: top } = path.parse(path.resolve(target));
  let p = top;
  for (const part of path.resolve(target).slice(top.length).split(path.sep).filter(Boolean)) {
    p = path.join(p, part);
    if (!fs.existsSync(p)) continue;
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) bad(`${p} is a symlink`);
    if (!st.isDirectory() && p !== path.resolve(target)) bad(`${p} is not a directory`);
    if (uid !== undefined && st.uid !== 0 && st.uid !== uid) bad(`${p} is owned by uid ${st.uid}`);
  }
}

function taskDir(root: string, taskId: string) {
  if (!ID.test(taskId)) bad('bad taskId');
  const dir = path.join(root, taskId);
  checkChain(dir);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o755 });
  checkChain(dir);
  return dir;
}

const sha256File = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

export function has(root: string, taskId: string, name: string, sha: string): boolean {
  if (!ID.test(taskId) || !NAME.test(name) || name.startsWith('.') || !SHA.test(sha)) bad('bad arguments');
  const file = path.join(root, taskId, name);
  if (!fs.existsSync(file)) return false;
  checkChain(file);
  return fs.lstatSync(file).isFile() && sha256File(file) === sha;
}

/** Байты из input → <root>/<taskId>/<name>, 0444; O_EXCL | O_NOFOLLOW, fsync, сверка sha256 и размера, атомарный link. */
export async function receive(root: string, args: string[], input: AsyncIterable<Buffer>): Promise<{ ok: true; path: string; existed: boolean }> {
  const [taskId = '', name = '', sha = '', sizeArg = ''] = args;
  const size = Number(sizeArg);
  if (!NAME.test(name) || name.startsWith('.') || !SHA.test(sha) || !Number.isInteger(size) || size < 1 || size > MAX) bad('bad arguments');
  const dir = taskDir(root, taskId);
  const final = path.join(dir, name);
  const tmp = path.join(dir, `.recv-${randomBytes(8).toString('hex')}`);
  const fd = fs.openSync(tmp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  const h = createHash('sha256');
  let n = 0;
  try {
    for await (const chunk of input) {
      n += chunk.length;
      if (n > size) bad(`more bytes than announced (${size})`);
      h.update(chunk);
      fs.writeSync(fd, chunk);
    }
    if (n !== size) bad(`got ${n} bytes, expected ${size}`);
    if (h.digest('hex') !== sha) bad('sha256 mismatch');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fs.chmodSync(tmp, 0o444);
    try {
      fs.linkSync(tmp, final); // атомарно и без перезаписи
      return { ok: true, path: final, existed: false };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      if (has(root, taskId, name, sha)) return { ok: true, path: final, existed: true };
      return bad(`${name} already exists with other content`);
    }
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
    fs.rmSync(tmp, { force: true });
  }
}

export function remove(root: string, taskId: string) {
  if (!ID.test(taskId)) bad('bad taskId');
  const dir = path.join(root, taskId);
  if (!fs.existsSync(dir)) return;
  checkChain(dir);
  for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { force: true });
  fs.rmdirSync(dir);
}

export async function recvMain(argv: string[], root = RECV_ROOT) {
  try {
    if (argv[0] === '--has') process.exit(has(root, argv[1] ?? '', argv[2] ?? '', argv[3] ?? '') ? 0 : 3);
    if (argv[0] === '--mkdir') return void (taskDir(root, argv[1] ?? ''), console.log(JSON.stringify({ ok: true, path: path.join(root, argv[1]!) })));
    if (argv[0] === '--remove') return void (remove(root, argv[1] ?? ''), console.log(JSON.stringify({ ok: true })));
    console.log(JSON.stringify(await receive(root, argv, process.stdin as AsyncIterable<Buffer>)));
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: e instanceof RecvError ? e.message : `recv failed: ${(e as Error).message}` }));
    process.exit(2);
  }
}
