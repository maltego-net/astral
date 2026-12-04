# Изолированный WSL-дистрибутив `kityz` для агентов (шаг 3.5). Идемпотентный: можно запускать сколько угодно раз.
#   powershell -ExecutionPolicy Bypass -File scripts\wsl\setup.ps1
# Что делает:
#   - ставит Ubuntu 24.04 под именем kityz в %LOCALAPPDATA%\kityz\wsl (Ubuntu-22.04 и docker-desktop не трогает);
#   - /etc/wsl.conf: interop выключен (из Linux не запустить cmd.exe / git.exe), диски Windows не монтируются, пользователь agent;
#   - монтирует ТОЛЬКО репозитории из WSL_MOUNTS (.env) и ТОЛЬКО на чтение: C:\work\crew-sandbox -> /src/crew-sandbox;
#   - пользователь agent без sudo и пароля; Node, git, bubblewrap, socat, claude, codex; никаких git-учёток;
#   - печатает команды для логина CLI (их выполняешь ты сам, один раз).
$ErrorActionPreference = 'Stop'
# в bash через stdin — UTF-8 без BOM (иначе первая строка скрипта начинается с невидимого символа)
$OutputEncoding = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$Distro = if ($env:WSL_DISTRO) { $env:WSL_DISTRO } else { 'kityz' }
$Location = Join-Path $env:LOCALAPPDATA 'kityz\wsl'
$NodeVersion = 'v24.15.0'
$Repo = Resolve-Path (Join-Path $PSScriptRoot '..\..')

function Say($msg) { Write-Host "[kityz-wsl] $msg" }
function Distros { (wsl.exe -l -q) -replace "`0", '' | Where-Object { $_.Trim() } | ForEach-Object { $_.Trim() } }
# скрипт внутри дистрибутива: base64 в аргументе — без stdin (PowerShell 5.1 дописывает BOM) и без экранирования
function InDistro([string]$user, [string]$script) {
  $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($script -replace "`r", '')))
  wsl.exe -d $Distro -u $user -- bash -c "echo $b64 | base64 -d | bash -euo pipefail" | Out-Host
  return $LASTEXITCODE
}
function AsRoot([string]$script) {
  $code = InDistro 'root' $script
  if ($code -ne 0) { throw "step failed in $Distro (exit $code)" }
}

# WSL_MOUNTS из .env: {"C:\\work\\crew-sandbox":"/src/crew-sandbox"}
$mounts = @{}
$envFile = Join-Path $Repo '.env'
if (Test-Path $envFile) {
  $line = Get-Content $envFile | Where-Object { $_ -match '^\s*WSL_MOUNTS\s*=' } | Select-Object -First 1
  if ($line) {
    $json = ($line -replace '^\s*WSL_MOUNTS\s*=\s*', '').Trim().Trim("'")
    (ConvertFrom-Json $json).PSObject.Properties | ForEach-Object { $mounts[$_.Name] = $_.Value }
  }
}
if ($mounts.Count -eq 0) { $mounts['C:\work\crew-sandbox'] = '/src/crew-sandbox'; Say 'WSL_MOUNTS не задан в .env — монтирую только C:\work\crew-sandbox' }

# 1. дистрибутив
if ((Distros) -notcontains $Distro) {
  Say "ставлю Ubuntu-24.04 как '$Distro' в $Location (несколько минут)…"
  New-Item -ItemType Directory -Force $Location | Out-Null
  wsl.exe --install Ubuntu-24.04 --name $Distro --location $Location --no-launch
  if ($LASTEXITCODE -ne 0) { throw 'wsl --install failed' }
} else { Say "дистрибутив '$Distro' уже есть" }

# 2. система: пакеты, пользователь agent, Node, CLI
Say 'пакеты, пользователь agent, Node, claude, codex…'
AsRoot @"
export DEBIAN_FRONTEND=noninteractive
if ! id agent >/dev/null 2>&1; then useradd -m -s /bin/bash agent; passwd -l agent >/dev/null; fi
# у agent нет sudo: не в группах sudo/admin
for g in sudo admin; do gpasswd -d agent `$g >/dev/null 2>&1 || true; done
if ! command -v bwrap >/dev/null || ! command -v socat >/dev/null || ! command -v rg >/dev/null; then
  apt-get update -qq && apt-get install -y -qq git ca-certificates curl xz-utils bubblewrap socat ripgrep >/dev/null
fi
if [ "`$(node -v 2>/dev/null)" != "$NodeVersion" ]; then
  curl -fsSL https://nodejs.org/dist/$NodeVersion/node-$NodeVersion-linux-x64.tar.xz | tar -xJ -C /usr/local --strip-components=1
fi
# CLI ставит root: agent не может их подменить
command -v claude >/dev/null || npm install -g --silent @anthropic-ai/claude-code
command -v codex >/dev/null || npm install -g --silent @openai/codex
mkdir -p /opt/kityz && chown root:root /opt/kityz && chmod 755 /opt/kityz
# песочница Codex по умолчанию читает всё: закрываем учётки и логи (управляемые требования — их пишет только root)
mkdir -p /etc/codex
cat > /etc/codex/requirements.toml <<'EOF'
[permissions.filesystem]
deny_read = ["/home/agent/.claude", "/home/agent/.claude.json", "/home/agent/.codex/auth.json", "/home/agent/.codex/sessions", "/home/agent/.codex/history.jsonl", "/home/agent/runs", "/opt/kityz"]
EOF
chmod 644 /etc/codex/requirements.toml
# никаких git-учёток; клонировать из /src (владелец — Windows) разрешено
git config --system --unset-all credential.helper || true
git config --system init.defaultBranch main
"@

# 3. wsl.conf и fstab: interop off, automount off, только /src на чтение
$fstab = ($mounts.GetEnumerator() | ForEach-Object { "$($_.Key -replace '\\','/') $($_.Value) drvfs ro,noatime,metadata 0 0" }) -join "`n"
# git 2.43 не понимает шаблон '/src/*': точные пути (upload-pack проверяет и сам .git)
$dirs = ($mounts.Values | ForEach-Object { "mkdir -p '$_'" }) -join "`n"
$dirs += "`ngit config --system --unset-all safe.directory || true`n" + (($mounts.Values | ForEach-Object { "git config --system --add safe.directory '$_'`ngit config --system --add safe.directory '$_/.git'" }) -join "`n")
Say "монтирую только на чтение: $(($mounts.GetEnumerator() | ForEach-Object { "$($_.Key) -> $($_.Value)" }) -join ', ')"
AsRoot @"
cat > /etc/wsl.conf <<'EOF'
# kityz: изоляция агентов. Из Linux нельзя запустить программы Windows, диски Windows не монтируются.
[interop]
enabled=false
appendWindowsPath=false
[automount]
enabled=false
mountFsTab=true
[user]
default=agent
[boot]
systemd=false
EOF
$dirs
# пустые точки монтирования дисков с первого запуска (до wsl.conf) — убрать
for d in /mnt/[a-z]; do [ -d "`$d" ] && ! mountpoint -q "`$d" && rmdir "`$d" 2>/dev/null || true; done
cat > /etc/fstab <<'EOF'
# kityz: только репозитории из WSL_MOUNTS, только на чтение
$fstab
EOF
"@

# 4. перезапуск дистрибутива — wsl.conf применяется при старте
Say 'перезапускаю дистрибутив, чтобы применились wsl.conf и fstab…'
wsl.exe --terminate $Distro | Out-Null
Start-Sleep -Seconds 2

# 5. проверка
$check = @'
set -u
fail=0
ok() { echo "  ok   $1"; }
bad() { echo "  FAIL $1"; fail=1; }
[ "$(id -un)" = agent ] && ok "user agent" || bad "user is $(id -un)"
sudo -n true 2>/dev/null && bad "agent has sudo" || ok "no sudo"
if command -v cmd.exe >/dev/null 2>&1 || [ -e /mnt/c ]; then bad "cmd.exe or /mnt/c present"; else ok "no cmd.exe, no /mnt/c"; fi
if ls /proc/sys/fs/binfmt_misc/WSLInterop >/dev/null 2>&1 && [ "$(head -1 /proc/sys/fs/binfmt_misc/WSLInterop 2>/dev/null)" = enabled ]; then bad "WSLInterop binfmt enabled"; else ok "interop off"; fi
# /mnt/wsl и /mnt/wslg — служебные WSL (resolv.conf, WSLg), дисков Windows там нет
[ -z "$(ls /mnt 2>/dev/null | grep -vxE 'wsl|wslg')" ] && ok "no Windows drives in /mnt" || bad "/mnt: $(ls /mnt | xargs)"
for d in /src/*; do touch "$d/.kityz-write-test" 2>/dev/null && { rm -f "$d/.kityz-write-test"; bad "$d writable"; } || ok "$d read-only"; done
git config --get credential.helper >/dev/null && bad "credential helper set" || ok "no git credentials"
command -v claude >/dev/null && ok "claude $(claude --version 2>/dev/null | head -1)" || bad "no claude"
command -v codex >/dev/null && ok "codex $(codex --version 2>/dev/null | head -1)" || bad "no codex"
command -v bwrap >/dev/null && ok "bubblewrap" || bad "no bubblewrap"
grep -q '/home/agent/.codex/auth.json' /etc/codex/requirements.toml 2>/dev/null && [ ! -w /etc/codex/requirements.toml ] && ok "codex sandbox: credentials deny_read" || bad "codex requirements.toml missing or writable"
exit $fail
'@ -replace "`r", ''
if ((InDistro 'agent' ($check -replace 'set -u', 'set +e')) -ne 0) { throw 'isolation check failed' }

Say 'готово. Один раз залогинь CLI внутри дистрибутива (под agent):'
Write-Host "    wsl -d $Distro -u agent -- claude          (внутри: /login, потом /exit)"
Write-Host "    wsl -d $Distro -u agent -- codex login --device-auth"
Write-Host "  Проверка: wsl -d $Distro -u agent -- cat /etc/wsl.conf"
