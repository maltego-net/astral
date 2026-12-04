#!/usr/bin/env bash
# Шаг 6.2 — робот-браузер на сервере. Один раз под root, повторный запуск ничего не ломает:
#   sudo bash /srv/kityz/scripts/deploy/browser-setup.sh
#   bash browser-setup.sh --units DIR   — только записать юнит и sudoers в DIR (проверка, без root)
# После обновления playwright-core в package-lock — запустить снова (Chromium закреплён за его версией).
#
# Кто есть кто:
#   kityz-browser — системный, без логина: browserd и Chromium. Профиль с логинами владельца — /var/lib/kityz-browser (0700),
#                   его не видят ни оркестратор, ни раннер, ни агенты;
#   kityz         — оркестратор, в группе kityz-browser: только сокет /run/kityz-browser/browserd.sock (0660).
# Сеть — nftables по uid (scripts/deploy/browser.nft): только HTTP(S) в интернет; LAN, tailnet и loopback закрыты.
# Песочница Chromium включена: Ubuntu ограничивает user namespaces через AppArmor — профиль kityz-chromium их разрешает
# только бинарнику Chromium из Playwright.
set -euo pipefail

ETC=/etc/kityz
# свои значения — из deploy.env (пишет server-setup.sh); переменные окружения важнее
[ -f "$ETC/deploy.env" ] && . "$ETC/deploy.env"
DEPLOY_USER=${DEPLOY_USER:-${SUDO_USER:-}}
APP=${APP_DIR:-/srv/kityz}
HOME_B=/var/lib/kityz-browser
SOCK=/run/kityz-browser/browserd.sock
NODE=${NODE:-$(command -v node)}
PW="$NODE $APP/node_modules/playwright-core/cli.js"
say() { printf '\n== %s\n' "$*"; }
[ -n "$DEPLOY_USER" ] || { echo "set DEPLOY_USER=<who deploys the code> (or run via sudo from that user)"; exit 1; }
UNITS=/etc/systemd/system
SUDOERS=/etc/sudoers.d

write_units() {
cat > "$UNITS"/kityz-browserd.service <<UNIT
[Unit]
Description=Kityz robot browser (browserd + Chromium)
After=network-online.target
Wants=network-online.target
Before=kityz-orchestrator.service

[Service]
User=kityz-browser
Group=kityz-browser
WorkingDirectory=$APP
Environment=NODE_ENV=production HOME=$HOME_B PLAYWRIGHT_BROWSERS_PATH=$HOME_B/ms-playwright BROWSERD_SOCKET=$SOCK BROWSERD_PROFILE=$HOME_B/profile
# сеть пользователя — до запуска Chromium (+ — от root)
ExecStartPre=+/usr/sbin/nft -f $ETC/browser.nft
ExecStart=$NODE apps/browserd/src/main.ts
Restart=always
RestartSec=5
RuntimeDirectory=kityz-browser
RuntimeDirectoryMode=0750
UMask=0007
MemoryMax=3G
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=$HOME_B
CapabilityBoundingSet=
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK

[Install]
WantedBy=multi-user.target
UNIT
cat > "$SUDOERS"/kityz-browser <<SUDO
$DEPLOY_USER ALL=(root) NOPASSWD: /usr/bin/systemctl restart kityz-browserd
SUDO
chmod 440 "$SUDOERS"/kityz-browser
}

if [ "${1:-}" = --units ]; then UNITS=${2:?--units DIR}; SUDOERS=$UNITS; mkdir -p "$UNITS" && write_units && echo "units → $UNITS"; exit 0; fi
[ "$(id -u)" = 0 ] || { echo "run with sudo"; exit 1; }

say "user and folders"
id kityz-browser >/dev/null 2>&1 || useradd --system --home-dir "$HOME_B" --shell /usr/sbin/nologin kityz-browser
install -d -o kityz-browser -g kityz-browser -m 700 "$HOME_B" "$HOME_B/profile"
id -nG kityz | grep -qw kityz-browser || usermod -aG kityz-browser kityz

say "Chromium (version pinned by playwright-core) → $HOME_B/ms-playwright"
$PW install-deps chromium || echo "!! install-deps failed (Ubuntu newer than Playwright knows?): install the missing libraries from the error above, then run this script again"
sudo -u kityz-browser env HOME="$HOME_B" PLAYWRIGHT_BROWSERS_PATH="$HOME_B/ms-playwright" $PW install --no-shell chromium

say "AppArmor: user namespaces for the Chromium sandbox"
cat > /etc/apparmor.d/kityz-chromium <<AA
abi <abi/4.0>,
include <tunables/global>

profile kityz-chromium $HOME_B/ms-playwright/chromium-*/chrome-linux*/chrome flags=(unconfined) {
  userns,
  include if exists <local/kityz-chromium>
}
AA
apparmor_parser -r /etc/apparmor.d/kityz-chromium

say "network rules (nftables, uid kityz-browser)"
install -o root -g root -m 644 "$APP/scripts/deploy/browser.nft" "$ETC/browser.nft"
nft -c -f "$ETC/browser.nft"

say "systemd"
write_units
visudo -cf "$SUDOERS"/kityz-browser
grep -q '^BROWSERD_SOCKET=' "$ETC/orchestrator.env" && sed -i "s|^BROWSERD_SOCKET=.*|BROWSERD_SOCKET=$SOCK|" "$ETC/orchestrator.env" || echo "BROWSERD_SOCKET=$SOCK" >> "$ETC/orchestrator.env"
systemctl daemon-reload
systemctl enable --now kityz-browserd
systemctl restart kityz-browserd kityz-orchestrator

say "check"
sleep 6
systemctl --no-pager --lines=0 status kityz-browserd | grep -E 'Active|●'
stat -c '%A %U:%G %n' "$HOME_B" "$HOME_B/profile" "$SOCK"
echo "orchestrator → browserd: $(sudo -u kityz curl -s --unix-socket $SOCK -X POST -d '{"op":"tabs"}' http://browserd/op)"
net() { sudo -u kityz-browser curl -s -o /dev/null -m 5 -w '%{http_code}' "$1" || true; }
echo "internet  https://example.com      → $(net https://example.com) (expect 200)"
echo "orchestrator http://127.0.0.1:7420 → $(net http://127.0.0.1:7420/health) (expect 000)"
GW=$(ip -4 route show default | awk '{print $3; exit}')
[ -n "$GW" ] && echo "router    http://$GW → $(net "http://$GW") (expect 000)"
echo "tailnet   http://100.100.100.100   → $(net http://100.100.100.100) (expect 000)"
echo "sandbox: $(journalctl -u kityz-browserd -n 50 --no-pager | grep -ci 'no-sandbox\|sandbox.*fail' || true) sandbox warnings in the log (expect 0)"
echo
echo "done. Connect sites: System → Robot browser → Connect (scan the WhatsApp QR from the live view)."
