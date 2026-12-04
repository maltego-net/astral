#!/usr/bin/env bash
# Шаг 5.0 — деплой Kityz на сервер (Ubuntu, после 1B). Один раз под root, повторный запуск ничего не ломает:
#   sudo bash ~/kityz-import/server-setup.sh            — оркестратор, раннер, HTTPS в tailnet, бэкап
#   sudo VAULT_REPO=git@github.com:me/vault.git bash ~/kityz-import/server-setup.sh vault  — клон vault (после deploy key)
#   bash server-setup.sh --units DIR                     — только записать юниты и sudoers в DIR (проверка, без root)
#   sudo SOURCE_DIR=<репо> bash …/server-setup.sh          — код из локальной папки (npm run setup на одной машине), а не из bare-репо
#
# Кто есть кто (имена — переменные, свои значения запоминаются в /etc/kityz/deploy.env):
#   DEPLOY_USER (кто запустил sudo) — деплой: код в APP_DIR (git pull, npm ci, сборка), перезапуск сервисов через узкое правило sudoers;
#   kityz       — системный, без логина: оркестратор, владеет БД (DATA_DIR) и .env (/etc/kityz/orchestrator.env);
#   AGENT_USER  (kityz-agent; если раннер уже стоит — его пользователь) — раннер и агенты: БД, .env оркестратора и vault ему недоступны.
# Сеть: оркестратор слушает только 127.0.0.1:7420; снаружи — tailscale serve https://<сервер>.ts.net:8443 (только tailnet).
# 443 не берём: его часто занимают другие сервисы (например, DNAT K3s может перехватить и адрес tailnet).
set -euo pipefail

ETC=/etc/kityz
# свои значения: переменные окружения > deploy.env > пользователь существующего раннера > значения по умолчанию
[ -f "$ETC/deploy.env" ] && . "$ETC/deploy.env"
UNITS=${UNITS:-/etc/systemd/system}
SUDOERS=${SUDOERS:-/etc/sudoers.d}
if [ "${1:-}" = --units ]; then UNITS=${2:?--units DIR}; SUDOERS=$UNITS; fi
DEPLOY_USER=${DEPLOY_USER:-${SUDO_USER:-}}
AGENT_USER=${AGENT_USER:-$(sed -n 's/^User=//p' "$UNITS/kityz-runner.service" 2>/dev/null || true)}
AGENT_USER=${AGENT_USER:-kityz-agent}
AGENT_HOME=${AGENT_HOME:-$(getent passwd "$AGENT_USER" 2>/dev/null | cut -d: -f6 || true)}
AGENT_HOME=${AGENT_HOME:-/home/$AGENT_USER}
APP=${APP_DIR:-/srv/kityz}
DATA=${DATA_DIR:-/var/lib/kityz}
IMPORT=${IMPORT:-/home/$DEPLOY_USER/kityz-import}   # сюда деплой кладёт bare-репо, orchestrator.env, runner.env и снимок БД
PORT=${PORT:-7420}
HTTPS_PORT=${HTTPS_PORT:-8443}
NODE=${NODE:-$(command -v node || true)}
say() { printf '\n== %s\n' "$*"; }
[ -n "$DEPLOY_USER" ] || { echo "set DEPLOY_USER=<who deploys the code> (or run via sudo from that user)"; exit 1; }

# юниты systemd и sudoers деплоя — отдельно, чтобы --units мог их записать без root
write_units() {
cat > "$UNITS"/kityz-orchestrator.service <<EOF
[Unit]
Description=Kityz orchestrator
After=network-online.target
Wants=network-online.target

[Service]
User=kityz
Group=kityz
WorkingDirectory=$APP
EnvironmentFile=$ETC/orchestrator.env
Environment=HOST=127.0.0.1 PORT=$PORT DB_PATH=$DATA/kityz.db NODE_ENV=production
ExecStart=$NODE apps/orchestrator/src/main.ts
Restart=on-failure
RestartSec=5
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=$DATA

[Install]
WantedBy=multi-user.target
EOF
cat > "$UNITS"/kityz-runner.service <<EOF
[Unit]
Description=Kityz runner ($AGENT_USER)
After=kityz-orchestrator.service
Wants=kityz-orchestrator.service

[Service]
User=$AGENT_USER
Group=$AGENT_USER
WorkingDirectory=$APP
EnvironmentFile=$ETC/runner.env
Environment=PATH=$AGENT_HOME/.local/bin:/usr/local/bin:/usr/bin:/bin ORCHESTRATOR_URL=ws://127.0.0.1:$PORT/runner RUNNER_EXECUTOR=local RUNNER_WORKTREES=$AGENT_HOME/worktrees
ExecStart=$NODE apps/runner/src/main.ts
Restart=on-failure
RestartSec=10
NoNewPrivileges=yes
# агенты не видят БД, .env оркестратора и vault
InaccessiblePaths=$DATA $ETC/orchestrator.env

[Install]
WantedBy=multi-user.target
EOF
cat > "$UNITS"/kityz-backup.service <<EOF
[Unit]
Description=Kityz SQLite backup (VACUUM INTO, 14 days)

[Service]
Type=oneshot
User=kityz
ExecStart=$NODE $APP/scripts/deploy/backup.mjs $DATA
EOF
cat > "$UNITS"/kityz-backup.timer <<EOF
[Unit]
Description=Daily Kityz backup

[Timer]
OnCalendar=*-*-* 03:30
Persistent=true

[Install]
WantedBy=timers.target
EOF
# 6.5: здоровье сервера — root-сборщик без сети раз в 5 мин; копия скрипта в /usr/local/lib (root не исполняет код из $APP)
cat > "$UNITS"/kityz-health.service <<EOF
[Unit]
Description=Kityz server health collector (root, no network)

[Service]
Type=oneshot
Group=kityz
UMask=0027
Environment=HEALTH_DIR=$DATA/health KITYZ_DATA=$DATA
ExecStart=$NODE /usr/local/lib/kityz/health-collect.mjs
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=$DATA/health
# без сети: только unix-сокеты (systemd, tailscaled)
RestrictAddressFamilies=AF_UNIX
IPAddressDeny=any
EOF
cat > "$UNITS"/kityz-health.timer <<EOF
[Unit]
Description=Kityz health every 5 minutes

[Timer]
OnBootSec=2min
OnUnitActiveSec=5min

[Install]
WantedBy=timers.target
EOF
# пуш напрямую, когда оркестратор лежит: под kityz, ключи VAPID из его .env, подписки из БД (чтение)
cat > "$UNITS"/kityz-push-direct.service <<EOF
[Unit]
Description=Kityz direct push (orchestrator is down)

[Service]
Type=oneshot
User=kityz
Group=kityz
WorkingDirectory=$APP
EnvironmentFile=$ETC/orchestrator.env
ExecStart=$NODE $APP/scripts/deploy/push-direct.mjs $DATA/kityz.db
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
EOF
# деплой без пароля: только перезапуск этих сервисов
cat > "$SUDOERS"/kityz-deploy <<EOF
$DEPLOY_USER ALL=(root) NOPASSWD: /usr/bin/systemctl restart kityz-orchestrator, /usr/bin/systemctl restart kityz-runner, /usr/bin/systemctl restart kityz-orchestrator kityz-runner, /usr/bin/systemctl start kityz-backup
EOF
chmod 440 "$SUDOERS"/kityz-deploy
}

if [ "${1:-}" = --units ]; then mkdir -p "$UNITS" && write_units && echo "units → $UNITS"; exit 0; fi
[ "$(id -u)" = 0 ] || { echo "run with sudo"; exit 1; }
[ -x "$NODE" ] || { echo "node not found for root: sudo NODE=\$(command -v node) … server-setup.sh"; exit 1; }
NODE_SRC=$NODE
# node из nvm лежит в home: сервисы (ProtectHome, чужой home 0750) его не видят, а root не должен исполнять файл, который пишет пользователь
case $NODE_SRC in /home/*|/root/*) NODE=/usr/local/lib/kityz/node ;; esac

if [ "${1:-}" = vault ]; then
  [ -n "${VAULT_REPO:-}" ] || { echo "set VAULT_REPO=git@github.com:<owner>/<vault>.git"; exit 1; }
  say "vault clone → $DATA/vault"
  if [ ! -d "$DATA/vault/.git" ]; then
    sudo -u kityz env GIT_SSH_COMMAND="ssh -i $DATA/.ssh/vault_ed25519 -o IdentitiesOnly=yes -o BatchMode=yes" git clone "$VAULT_REPO" "$DATA/vault"
  fi
  sudo -u kityz git -C "$DATA/vault" config user.name "Kityz (server)"
  sudo -u kityz git -C "$DATA/vault" config user.email "kityz@$(hostname)"
  for kv in "VAULT_PATH=$DATA/vault" "VAULT_GIT=sync" "VAULT_GIT_SSH_KEY=$DATA/.ssh/vault_ed25519"; do
    k=${kv%%=*}
    grep -q "^$k=" "$ETC/orchestrator.env" && sed -i "s|^$k=.*|$kv|" "$ETC/orchestrator.env" || echo "$kv" >> "$ETC/orchestrator.env"
  done
  systemctl restart kityz-orchestrator
  echo "vault connected; orchestrator restarted"
  exit 0
fi

say "users and folders"
id kityz >/dev/null 2>&1 || useradd --system --home-dir "$DATA" --shell /usr/sbin/nologin kityz
install -d -o kityz -g kityz -m 700 "$DATA" "$DATA/backups" "$DATA/.ssh"
# 6.5: health.json пишет root-сборщик, оркестратор (группа kityz) только читает
install -d -o root -g kityz -m 750 "$DATA/health"
install -d -o root -g root -m 755 "$ETC"
install -d -o "$DEPLOY_USER" -g "$(id -gn "$DEPLOY_USER")" -m 755 "$APP"
id "$AGENT_USER" >/dev/null 2>&1 || useradd --create-home --home-dir "$AGENT_HOME" --shell /bin/bash "$AGENT_USER"
install -d -o "$AGENT_USER" -g "$AGENT_USER" -m 700 "$AGENT_HOME/src" "$AGENT_HOME/worktrees"
# свои значения — на следующие запуски (и для browser-setup.sh)
printf ': "${DEPLOY_USER:=%s}"\n: "${AGENT_USER:=%s}"\n: "${APP_DIR:=%s}"\n: "${DATA_DIR:=%s}"\n' "$DEPLOY_USER" "$AGENT_USER" "$APP" "$DATA" > "$ETC/deploy.env"

say "secrets from $IMPORT"
if [ -f "$IMPORT/orchestrator.env" ]; then install -o root -g kityz -m 640 "$IMPORT/orchestrator.env" "$ETC/orchestrator.env" && shred -u "$IMPORT/orchestrator.env"; fi
if [ -f "$IMPORT/runner.env" ]; then install -o root -g "$AGENT_USER" -m 640 "$IMPORT/runner.env" "$ETC/runner.env" && shred -u "$IMPORT/runner.env"; fi
[ -f "$ETC/orchestrator.env" ] && [ -f "$ETC/runner.env" ] || { echo "missing $ETC/*.env — run the deploy from the PC first"; exit 1; }
if [ -f "$IMPORT/kityz.db" ] && [ ! -f "$DATA/kityz.db" ]; then
  install -o kityz -g kityz -m 600 "$IMPORT/kityz.db" "$DATA/kityz.db" && rm -f "$IMPORT/kityz.db"
  echo "database imported"
fi

SRC=${SOURCE_DIR:-$IMPORT/kityz.git}
say "code → $APP (from $SRC)"
if [ ! -d "$APP/.git" ]; then sudo -u "$DEPLOY_USER" git clone "$SRC" "$APP"; else sudo -u "$DEPLOY_USER" git -C "$APP" pull --ff-only; fi
sudo -u "$DEPLOY_USER" bash -c "PATH=$(dirname "$NODE_SRC"):\$PATH; cd $APP && npm ci --no-audit --no-fund && npm run build:web"

say "vault deploy key (add it to the vault repo on GitHub with write access)"
[ -f "$DATA/.ssh/vault_ed25519" ] || sudo -u kityz ssh-keygen -q -t ed25519 -N '' -C "kityz@$(hostname):vault" -f "$DATA/.ssh/vault_ed25519"
# GitHub host key (опубликован GitHub), без доверия при первом подключении
echo 'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl' > "$DATA/.ssh/known_hosts"
chown kityz:kityz "$DATA/.ssh/known_hosts"

say "systemd"
# 6.5: здоровье сервера — root-сборщик без сети раз в 5 мин; копия скрипта в /usr/local/lib (root не исполняет код из $APP)
command -v smartctl >/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -y -qq smartmontools
# 1.0: локальный OCR сканов — номера на фото маскируются до модели (apps/orchestrator/src/legal/ocr.ts)
{ command -v tesseract && command -v pdftoppm && tesseract --list-langs 2>/dev/null | grep -qx deu; } >/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -y -qq tesseract-ocr tesseract-ocr-deu poppler-utils
# песочница: bwrap вокруг всех запусков агентов на сервере, socat для песочницы Claude в сессиях
{ command -v bwrap && command -v socat; } >/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -y -qq bubblewrap socat
# проверка секретов перед вливанием задач агентов в dev; без него вливание не идёт
command -v gitleaks >/dev/null || curl -sSfL https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz | tar -xz -C /usr/local/bin gitleaks
install -d -o root -g root -m 755 /usr/local/lib/kityz
[ "$NODE" = "$NODE_SRC" ] || install -o root -g root -m 755 "$NODE_SRC" "$NODE"  # копия обновляется повторным запуском
install -o root -g root -m 755 "$APP/scripts/deploy/health-collect.mjs" /usr/local/lib/kityz/health-collect.mjs
write_units
visudo -cf "$SUDOERS"/kityz-deploy
systemctl daemon-reload
systemctl enable --now kityz-orchestrator kityz-runner kityz-backup.timer kityz-health.timer
systemctl restart kityz-orchestrator kityz-runner

if command -v tailscale >/dev/null; then
  say "https in the tailnet"
  tailscale serve --bg --https=$HTTPS_PORT http://127.0.0.1:$PORT
  tailscale serve status
fi

say "check"
sleep 4
curl -fsS "http://127.0.0.1:$PORT/version" && echo
systemctl --no-pager --lines=0 status kityz-orchestrator kityz-runner | grep -E 'Active|●'
for cli in claude codex; do
  if sudo -u "$AGENT_USER" bash -lc "command -v $cli" >/dev/null 2>&1; then echo "$AGENT_USER: $cli installed"; else echo "$AGENT_USER: $cli NOT installed"; fi
done
[ -f "$AGENT_HOME/.claude/.credentials.json" ] && echo "$AGENT_USER: claude logged in" || echo "$AGENT_USER: claude NOT logged in — sudo -iu $AGENT_USER claude"
[ -f "$AGENT_HOME/.codex/auth.json" ] && echo "$AGENT_USER: codex logged in" || echo "$AGENT_USER: codex NOT logged in — sudo -iu $AGENT_USER codex login --device-auth"
echo
echo "vault deploy key (GitHub → vault repo → Settings → Deploy keys → Allow write access):"
cat "$DATA/.ssh/vault_ed25519.pub"
echo
if command -v tailscale >/dev/null; then
  echo "done: https://$(tailscale status --json | sed -n 's/.*"DNSName": "\([^"]*\)\.".*/\1/p' | head -1):$HTTPS_PORT"
else
  echo "done: http://127.0.0.1:$PORT (phone and HTTPS: docs/INSTALL.md)"
fi
