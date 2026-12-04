#!/usr/bin/env bash
# Установка на Ubuntu / Debian (6.6): Node по .nvmrc (через nvm, без sudo — если его нет или он старый), зависимости, мастер.
#   ./scripts/install.sh            потом: npm start
#   ./scripts/install.sh --no-setup  только Node и зависимости (CI)
set -euo pipefail
cd "$(dirname "$0")/.."
want=$(tr -d '[:space:]' < .nvmrc)
say() { printf '\n== %s\n' "$*"; }
major() { node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }

command -v git >/dev/null || { echo "git is missing: sudo apt-get install -y git"; exit 1; }
command -v curl >/dev/null || { echo "curl is missing: sudo apt-get install -y curl"; exit 1; }

fresh_nvm=0
if [ "$(major)" -lt "$want" ]; then
  export NVM_DIR="$HOME/.nvm"
  if [ ! -s "$NVM_DIR/nvm.sh" ]; then
    say "Node $want via nvm (into ~/.nvm, no sudo)"
    curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
    fresh_nvm=1
  fi
  # shellcheck source=/dev/null
  . "$NVM_DIR/nvm.sh" --no-use # иначе nvm.sh сам делает `nvm use` по .nvmrc, Node ещё нет → код 3 и set -e
  nvm install "$want"
  nvm alias default "$want" >/dev/null
fi
say "Node $(node -v), npm $(npm -v)"

say "dependencies"
npm ci --no-audit --no-fund

if [ "${1:-}" != --no-setup ]; then
  say "setup"
  npm run setup
fi
echo
[ "$fresh_nvm" = 1 ] && echo "Node was installed with nvm: open a new terminal (or run: source ~/.nvm/nvm.sh) before npm start."
echo "Next: npm start"
