#!/usr/bin/env bash
# Проверка бэкапа вне сервера перед восстановлением — локально, ничего не трогает:
# расшифровать снимок из artifact kityz-db-N (age), распаковать, PRAGMA integrity_check (только чтение).
#   bash scripts/deploy/restore-check.sh <kityz-YYYY-MM-DD.db.gz.age> <ключ age, astral-backup.key> [куда положить .db]
# Результат — новый файл .db (0600) рядом со снимком; существующий файл не перезаписывается. Сервер не трогается:
# как положить базу на место — docs/INSTALL.md → Restore.
set -euo pipefail

in=${1:?usage: restore-check.sh <kityz-YYYY-MM-DD.db.gz.age> <age key file> [out.db]}
key=${2:?usage: restore-check.sh <kityz-YYYY-MM-DD.db.gz.age> <age key file> [out.db]}
out=${3:-${in%.gz.age}}
[ "$out" != "$in" ] || out="$in.db"

command -v age >/dev/null || { echo "age is not installed: https://age-encryption.org" >&2; exit 1; }
[ -f "$in" ] || { echo "$in: no such file" >&2; exit 1; }
[ -f "$key" ] || { echo "$key: no such key file" >&2; exit 1; }
[ ! -e "$out" ] || { echo "$out already exists: not overwriting it (pass another output path)" >&2; exit 1; }
head -c 21 "$in" | grep -q '^age-encryption.org/v1' || { echo "$in is not an age file" >&2; exit 1; }

umask 077 # расшифрованная база — только владельцу
tmp=$(mktemp "$out.XXXXXX")
trap 'rm -f "$tmp"' EXIT
age -d -i "$key" "$in" | gunzip > "$tmp"

# sqlite3, если есть; иначе node:sqlite (Node 24 нужен Astral и так). Оба — только чтение.
integrity() {
  if command -v sqlite3 >/dev/null; then
    sqlite3 -readonly "$1" 'PRAGMA integrity_check'
  else
    node -e 'const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1], { readOnly: true });
      console.log(db.prepare("PRAGMA integrity_check").all().map((r) => r.integrity_check).join("\n"));' "$1"
  fi
}
result=$(integrity "$tmp" 2>&1) || true
if [ "$result" != ok ]; then
  echo "integrity_check failed: $result" >&2
  exit 1
fi
mv "$tmp" "$out"
trap - EXIT
echo "ok: $out ($(wc -c < "$out" | tr -d ' ') bytes, integrity_check ok)"
