# Установка на Windows 11 (6.6): Node и Git через winget (если нет или Node старый), проверка WSL2, зависимости, мастер.
#   powershell -ExecutionPolicy Bypass -File scripts\install.ps1            потом: npm start
#   powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -NoSetup   только Node и зависимости (CI)
param([switch]$NoSetup)
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')
$want = [int](Get-Content .nvmrc -Raw).Trim()

function Say($msg) { Write-Host "`n== $msg" }
function RefreshPath { $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User') }
function NodeMajor { try { [int]((node -v).TrimStart('v').Split('.')[0]) } catch { 0 } }
function WingetInstall($id) {
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) { throw "winget is missing: install 'App Installer' from the Microsoft Store, or install $id by hand" }
  winget install --id $id -e --source winget --accept-package-agreements --accept-source-agreements
  RefreshPath
}

if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Say 'Git'; WingetInstall 'Git.Git' }
if ((NodeMajor) -lt $want) { Say "Node $want+"; WingetInstall 'OpenJS.NodeJS.LTS' }
if ((NodeMajor) -lt $want) { throw "Node $want+ is needed; winget installed $(node -v). Install Node $want from nodejs.org and run this again." }
Say "Node $(node -v), npm $(npm -v)"

# WSL2 — изоляция агентов (scripts\wsl\setup.ps1 ставит отдельный дистрибутив kityz; чужие дистрибутивы не трогает)
wsl.exe --status *> $null
if ($LASTEXITCODE -ne 0) {
  Write-Warning 'WSL2 is not installed. Agents need it for isolation. In an ADMIN PowerShell: wsl --install --no-distribution, reboot, then run setup again (npm run setup).'
}

Say 'dependencies'
npm ci --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }

if (-not $NoSetup) {
  Say 'setup'
  npm run setup
}
Write-Host "`nNext: npm start"
