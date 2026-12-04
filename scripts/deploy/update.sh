#!/usr/bin/env bash
# Обновление на сервере (5.0), под пользователем деплоя (DEPLOY_USER), без пароля: код из ~/kityz-import/kityz.git (туда пушит ПК), сборка, перезапуск.
#   ssh <DEPLOY_USER>@<сервер> bash /srv/kityz/scripts/deploy/update.sh
# Миграции БД применяются при старте оркестратора; перед этим — бэкап (kityz-backup).
set -euo pipefail
[ -f /etc/kityz/deploy.env ] && . /etc/kityz/deploy.env
cd "${APP_DIR:-/srv/kityz}"
git pull --ff-only
npm ci --no-audit --no-fund
npm run build:web
sudo -n /usr/bin/systemctl start kityz-backup
# робот-браузер (6.2) — если поставлен browser-setup.sh; его вкладки закрываются, профиль цел
[ -f /etc/systemd/system/kityz-browserd.service ] && sudo -n /usr/bin/systemctl restart kityz-browserd
sudo -n /usr/bin/systemctl restart kityz-orchestrator kityz-runner
# 6.5: копию сборщика здоровья (root) обновляет только server-setup.sh — sudoers не расширяем
[ -f /usr/local/lib/kityz/health-collect.mjs ] && ! cmp -s scripts/deploy/health-collect.mjs /usr/local/lib/kityz/health-collect.mjs && echo "health collector changed: sudo bash /srv/kityz/scripts/deploy/server-setup.sh"
command -v tesseract >/dev/null || echo "scan OCR (1.0) is not installed: sudo bash /srv/kityz/scripts/deploy/server-setup.sh"
sleep 4
curl -fsS http://127.0.0.1:7420/version && echo
