#!/usr/bin/env bash
# Бэкап вне сервера (один раз, с sudo): пользователь kityz-offsite, которому по SSH доступна ровно одна команда —
# зашифрованный снимок базы (offsite.mjs от имени kityz). Его зовёт .github/workflows/backup.yml.
#   sudo bash scripts/deploy/offsite-setup.sh "<публичный SSH-ключ для GitHub>" "<публичный ключ age: age1…>"
# Повторный запуск заменяет оба ключа. Отключить: sudo userdel -r kityz-offsite && sudo rm /etc/sudoers.d/kityz-offsite
set -euo pipefail
SSH_KEY=${1:?usage: offsite-setup.sh "<ssh public key>" "<age1… public key>"}
AGE_KEY=${2:?usage: offsite-setup.sh "<ssh public key>" "<age1… public key>"}
APP=${APP_DIR:-/srv/kityz}
DATA=${DATA_DIR:-/var/lib/kityz}
NODE=${NODE:-/usr/bin/node}
[ "$(id -u)" = 0 ] || { echo "run with sudo"; exit 1; }
[[ $SSH_KEY =~ ^ssh-ed25519\ [A-Za-z0-9+/=]+(\ .*)?$ ]] || { echo "the first argument must be an ssh-ed25519 public key"; exit 1; }
[[ $AGE_KEY =~ ^age1[0-9a-z]{58}$ ]] || { echo "the second argument must be an age public key (age1…)"; exit 1; }

command -v age >/dev/null || apt-get install -y age
id kityz-offsite >/dev/null 2>&1 || useradd --system --create-home --shell /bin/sh kityz-offsite

# публичный ключ age — не секрет; kityz читает его при каждом снимке
install -d -m 755 /etc/kityz
printf '%s\n' "$AGE_KEY" > /etc/kityz/offsite.age-recipient
chmod 644 /etc/kityz/offsite.age-recipient

CMD="$NODE $APP/scripts/deploy/offsite.mjs $DATA /etc/kityz/offsite.age-recipient"
# restrict: ни шелла, ни пробросов, ни pty; что бы ни попросил клиент — выполняется только CMD
install -d -m 700 -o kityz-offsite -g kityz-offsite /home/kityz-offsite/.ssh
printf 'restrict,command="sudo -n -u kityz %s" %s\n' "$CMD" "$SSH_KEY" > /home/kityz-offsite/.ssh/authorized_keys
chown kityz-offsite:kityz-offsite /home/kityz-offsite/.ssh/authorized_keys
chmod 600 /home/kityz-offsite/.ssh/authorized_keys

printf 'kityz-offsite ALL=(kityz) NOPASSWD: %s\n' "$CMD" > /etc/sudoers.d/kityz-offsite
chmod 440 /etc/sudoers.d/kityz-offsite
visudo -cf /etc/sudoers.d/kityz-offsite >/dev/null

echo "ok. Host key for the BACKUP_KNOWN_HOSTS secret:"
for f in /etc/ssh/ssh_host_ed25519_key.pub; do printf '%s %s\n' "${BACKUP_HOST:-<tailscale-ip>}" "$(cut -d' ' -f1,2 "$f")"; done
