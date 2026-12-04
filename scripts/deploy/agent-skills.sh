#!/usr/bin/env bash
# Навыки и плагины для учётки агентов (crew): плагины из claude-plugins-official и ponytail, языковой сервер для
# typescript-lsp и, если передан архив, свои навыки в ~/.claude/skills. Видно на экране System → Skills.
#   sudo bash scripts/deploy/agent-skills.sh [/tmp/astral-skills.tgz]
# Повторный запуск безопасен: уже установленное просто остаётся.
set -uo pipefail
AGENT_USER=${AGENT_USER:-crew}
[ "$(id -u)" = 0 ] || { echo "run with sudo"; exit 1; }
HOME_DIR=$(getent passwd "$AGENT_USER" | cut -d: -f6)
CLAUDE=${CLAUDE_BIN:-$HOME_DIR/.local/bin/claude}
[ -x "$CLAUDE" ] || { echo "claude not found at $CLAUDE (set CLAUDE_BIN)"; exit 1; }
as() { sudo -u "$AGENT_USER" -H "$@"; }

PLUGINS=(superpowers typescript-lsp context7 feature-dev code-review pr-review-toolkit code-simplifier playwright
  frontend-design modern-web-guidance security-guidance claude-security semgrep claude-md-management skill-creator)
failed=()

as "$CLAUDE" plugin marketplace add anthropics/claude-plugins-official >/dev/null 2>&1 || true
as "$CLAUDE" plugin marketplace add DietrichGebert/ponytail >/dev/null 2>&1 || true
for p in "${PLUGINS[@]}"; do
  echo "== $p"
  as "$CLAUDE" plugin install "$p@claude-plugins-official" || failed+=("$p")
done
echo "== ponytail"
as "$CLAUDE" plugin install ponytail@ponytail || failed+=(ponytail)

# typescript-lsp — обёртка над языковым сервером: ставим его в ~/.local агента (он в PATH раннера)
echo "== typescript-language-server"
as npm install -g --prefix "$HOME_DIR/.local" typescript typescript-language-server >/dev/null || failed+=(typescript-language-server)

if [ -n "${1:-}" ]; then
  echo "== skills from $1"
  install -d -o "$AGENT_USER" -g "$AGENT_USER" "$HOME_DIR/.claude/skills"
  tar -xzf "$1" -C "$HOME_DIR/.claude/skills" --no-same-owner && chown -R "$AGENT_USER:$AGENT_USER" "$HOME_DIR/.claude/skills" || failed+=("skills archive")
fi

echo
echo "done. failed: ${failed[*]:-none}"
echo "Open System → Skills in Astral to see what the agents have now."
