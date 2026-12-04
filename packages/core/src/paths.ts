import path from 'node:path';

export type PathFlavor = 'win32' | 'posix';

/**
 * Лежит ли `target` внутри одного из разрешённых корней (белый список раннера).
 *
 * Чисто строковая проверка: нормализует `..`, учитывает регистр на Windows
 * и ловит «префиксный» трюк (`C:\work2` не внутри `C:\work`).
 * Симлинки и junction-точки здесь не видны — раннер обязан дополнительно
 * сверять `fs.realpath` перед запуском задачи.
 */
export function isInsideRoots(target: string, roots: readonly string[], flavor: PathFlavor): boolean {
  const p = flavor === 'win32' ? path.win32 : path.posix;
  if (!p.isAbsolute(target)) return false;
  const norm = (s: string) => {
    const r = p.resolve(s);
    return flavor === 'win32' ? r.toLowerCase() : r;
  };
  const t = norm(target);
  return roots.some((root) => {
    if (!p.isAbsolute(root)) return false;
    const rel = p.relative(norm(root), t);
    return rel === '' || (!rel.startsWith('..') && !p.isAbsolute(rel));
  });
}

/** Секреты: .env (кроме примеров), ключи SSH, конфиги с токенами, приватная папка раннера. */
export function isSecretPath(p: string): boolean {
  const parts = p.replace(/\\/g, '/').toLowerCase().split('/');
  const base = parts.at(-1) ?? '';
  if (['.ssh', '.kityz', '.aws', '.gnupg', '.claude', '.codex'].some((d) => parts.includes(d))) return true;
  if (base === '.claude.json') return true;
  if (/^\.env(\..+)?$/.test(base) && !/\.(example|sample|template)$/.test(base)) return true;
  return ['.npmrc', '.netrc', '.git-credentials', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'credentials.json', '.pypirc'].includes(base);
}
