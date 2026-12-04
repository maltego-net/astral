# Install

| Profile | What runs where | When |
|---|---|---|
| **demo** | everything in a temp folder, made-up data, no engines | look around: `npm ci && npm run demo` |
| **single** | orchestrator + runner on one Linux machine or Windows PC | the quick start below |
| **server + PC** | orchestrator + runner on an always-on server, a runner on your PC | how Astral is meant to run ([below](#server--pc)) |
| **runner** | only a runner, joining someone's orchestrator with a token | an extra machine |

Requirements: Node 24 (`.nvmrc`), git, and for agents [Claude Code](https://docs.claude.com/en/docs/claude-code) and/or [Codex](https://github.com/openai/codex) installed and logged in. macOS is not tested.

## Single — Linux (Ubuntu 24.04)

```
git clone https://github.com/maltego-net/astral && cd astral
./scripts/install.sh      # Node via nvm if needed (no sudo), npm ci, then the setup wizard
npm start
```

Open `http://127.0.0.1:7420` and paste `APP_TOKEN` from `.env`. Give Kevin a task in a folder you allowed in the wizard.

**Isolation.** The wizard asks whether agents should run as a separate user `kityz-agent`. Yes (recommended) prints and, after you confirm, runs `sudo SOURCE_DIR=… bash scripts/deploy/server-setup.sh`: users `kityz` (orchestrator) and `kityz-agent` (agents), systemd services, a nightly backup and the health collector. The services then run Astral — `npm start` is not needed. Log the engines in **as the agent user**:

```
sudo -iu kityz-agent        # then install and log in: claude, and/or codex login --device-auth
```

No means agents run as you, with your files and keys; the app shows "Agents run without isolation" until you re-run `npm run setup`.

## Single — Windows 11

```
git clone https://github.com/maltego-net/astral; cd astral
powershell -ExecutionPolicy Bypass -File scripts\install.ps1
npm start
```

No git yet? `winget install -e --id Git.Git`, then open a new PowerShell.

Agents run in a dedicated WSL distro `kityz` (Ubuntu 24.04, user without sudo or credentials, Windows drives not mounted, your project folders mounted **read-only**). It needs WSL2: in an **admin** PowerShell `wsl --install --no-distribution`, reboot, `npm run setup` again. The wizard runs `scripts\wsl\setup.ps1`; it never touches your other distros and prints the commands to log Claude Code / Codex in **inside** the distro.

## Server + PC

The server can be an old laptop or a mini PC with Ubuntu Server 24.04+, always on, lid closed.

1. **Tailscale** on the server, the PC and the phone ([tailscale.com/download](https://tailscale.com/download)). Astral never opens ports to the internet; HTTPS comes from `tailscale serve`.
2. **On the server:**
   ```
   git clone https://github.com/maltego-net/astral && cd astral
   ./scripts/install.sh       # profile: server, isolation: yes
   ```
   The services start; `server-setup.sh` publishes the app at `https://<server>.<tailnet>.ts.net:8443` inside your tailnet. Log the engines in as `kityz-agent` (see above).
3. **A token for the PC.** On the server:
   ```
   node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
   sudoedit /etc/kityz/orchestrator.env      # RUNNER_TOKENS='{"<server>":"…","home-pc":"<the new token>"}'
   sudo systemctl restart kityz-orchestrator
   ```
4. **On the PC:** install as above, and in the wizard choose profile `runner`, URL `wss://<server>.<tailnet>.ts.net:8443/runner`, the token from step 3. `npm start` runs only the runner; tasks for folders on the PC wait until it connects.
5. **Updates** from your own git remote: push to the server and run `bash /srv/kityz/scripts/deploy/update.sh` as the deploy user (it backs up the database before restarting). With `SOURCE_DIR`, pull in that folder first.

## Phone (PWA and push)

Push notifications and "Add to Home Screen" need HTTPS. With Tailscale: `tailscale serve --bg --https=8443 http://127.0.0.1:7420` (the server profile does this), open `https://<machine>.<tailnet>.ts.net:8443` on the phone, Share → Add to Home Screen, open it from the home screen and turn notifications on in the Notifications card. Your own reverse proxy with a real certificate works too; keep the orchestrator on `127.0.0.1`.

## Optional parts (all off by default)

| Part | How | Notes |
|---|---|---|
| Obsidian vault | wizard: path to the vault | starts **read-only**; then `VAULT_MODE=propose-only`, then `normal` ([VAULT.md](VAULT.md)). On a server the vault is a git clone: `sudo VAULT_REPO=git@github.com:you/vault.git bash scripts/deploy/server-setup.sh vault` |
| Voice | `node scripts/whisper/setup.mjs` (as the runner's user) | pinned whisper.cpp build + model, checked by sha256 |
| Robot browser | `sudo bash scripts/deploy/browser-setup.sh` on the server | Chromium as `kityz-browser`, network limited by nftables; connect sites in System → Robot browser |
| Calendars | Life → Calendar → Calendars | iCal links, stored encrypted |
| Server health | included in `server-setup.sh` | SMART, battery, units, disk, backups → System → Activity |
| Desktop app | `npm run desktop:build` | Tauri; the island sees only approval cards (its own token, `DEVICE_TOKENS`) |

## Update

- `npm start` installs: `npm run update && npm start` (pull, npm ci, database backup, web build).
- Services: `bash /srv/kityz/scripts/deploy/update.sh` (pull, build, backup, restart). If it says the health collector changed, run `server-setup.sh` once more.
- Database migrations run on start, after the backup. Compatibility promise and rollback: [UPGRADING.md](UPGRADING.md).

## Backup

- Services: nightly `VACUUM INTO` at 03:30, 14 days, in `/var/lib/kityz/backups` — the **same disk**: copy them somewhere else too.
- `npm start` installs: the database is `data/kityz.db` (plus `-wal`); stop Astral and copy the `data/` folder, or `sqlite3 data/kityz.db ".backup kityz-backup.db"` while running.
- `.env` holds your keys: back it up privately. A new `SECRETS_KEY` makes saved calendar links unreadable; new VAPID keys unsubscribe your phone.

### Off the server: GitHub Actions, every 3 days, kept 30 days

`.github/workflows/backup.yml` joins your tailnet, runs one fixed SSH command on the server and stores the result as a workflow artifact that GitHub deletes after 30 days. The server encrypts the snapshot with [age](https://age-encryption.org) before it leaves: GitHub only ever holds ciphertext, and only you hold the key. The vault is not included — it already syncs to its own Git repository. `.env` is not included either: keep it in your password manager.

1. **Your key** (on your computer): `age-keygen -o astral-backup.key`. Put the file in your password manager and delete it from disk; the printed `age1…` line is the public key.
2. **SSH key for GitHub**: `ssh-keygen -t ed25519 -N "" -C astral-backup -f astral-backup-ssh`.
3. **Server** (once): `sudo bash /srv/kityz/scripts/deploy/offsite-setup.sh "$(cat astral-backup-ssh.pub)" "age1…"`. It installs `age`, creates the user `kityz-offsite` whose only allowed command is the encrypted snapshot, and prints the server's host key line.
4. **Tailscale**: in the access controls add `"tagOwners": {"tag:ci": ["autogroup:admin"]}` and a rule that lets `tag:ci` reach only the server on port 22; then Settings → OAuth clients → a client with the `auth_keys` write scope and tag `tag:ci`.
5. **GitHub** → the repository → Settings → Secrets → Actions: `TS_OAUTH_CLIENT_ID`, `TS_OAUTH_SECRET`, `BACKUP_SSH_KEY` (the private file `astral-backup-ssh`, then delete it), `BACKUP_KNOWN_HOSTS` (the line from step 3), `BACKUP_HOST` (the server's Tailscale IP).
6. Actions → Backup → **Run workflow** once and check the artifact appears.

### Restore from the off-server backup

Everything written after the snapshot (tasks, memory, spending) is lost, so pick the newest artifact that is still good. Your vault is a separate git repo and is not affected.

1. **Download** (on your computer, inside your clone of the repository or with `-R <owner>/<repo>`, with the [GitHub CLI](https://cli.github.com) logged in): list the backup runs, then download the artifact of the run you want. It is called `kityz-db-<run number>` and holds one file, `kityz-YYYY-MM-DD.db.gz.age`. `gh` unzips it into `restore/kityz-db-<run number>/`.
   ```bash
   gh run list --workflow backup.yml --status success --limit 10
   ```
   ```bash
   gh run download <run id> --dir restore
   ```
2. **Decrypt and check, locally.** Take `astral-backup.key` out of your password manager. `scripts/deploy/restore-check.sh` decrypts the snapshot, unpacks it and runs `PRAGMA integrity_check` read-only. It writes `kityz-YYYY-MM-DD.db` next to the snapshot (mode 0600), never overwrites a file and touches nothing else:
   ```bash
   bash scripts/deploy/restore-check.sh restore/kityz-db-*/kityz-YYYY-MM-DD.db.gz.age astral-backup.key
   ```
   It does the same as `age -d -i astral-backup.key kityz-YYYY-MM-DD.db.gz.age | gunzip > kityz.db` followed by `sqlite3 kityz.db 'PRAGMA integrity_check'`, which must print `ok`. It uses `node:sqlite` when `sqlite3` is not installed. Delete the key file from disk when you are done.
3. **Copy it to the server**, into your own home there:
   ```bash
   scp restore/kityz-db-*/kityz-YYYY-MM-DD.db <you>@<server>:kityz-restore.db
   ```
4. **On the server** (needs full sudo, not only the deploy user's narrow rule): stop the orchestrator and keep a copy of the current database, including its `-wal` and `-shm` files.
   ```bash
   sudo systemctl stop kityz-orchestrator
   ```
   ```bash
   sudo -u kityz sh -c 'cd /var/lib/kityz && d=backups/before-restore-$(date +%F-%H%M) && mkdir -p "$d" && cp -p kityz.db* "$d"/'
   ```
5. **Put the restored file in place**, owned by `kityz` with mode 0600. Delete the old `-wal` and `-shm` first: SQLite would otherwise replay the old write-ahead log onto the restored file.
   ```bash
   sudo -u kityz rm -f /var/lib/kityz/kityz.db-wal /var/lib/kityz/kityz.db-shm
   ```
   ```bash
   sudo install -o kityz -g kityz -m 600 ~/kityz-restore.db /var/lib/kityz/kityz.db && rm ~/kityz-restore.db
   ```
6. **Start** the orchestrator and check it answers. If the snapshot is from an older version, its migrations run now.
   ```bash
   sudo systemctl start kityz-orchestrator
   ```
   ```bash
   curl -fsS http://127.0.0.1:7420/version
   ```

Something wrong? Stop the orchestrator again, put the files from `backups/before-restore-…` back the same way, and start it.

## Uninstall

- `npm start` installs: stop it, delete the folder and `~/.kityz`.
- Services: `sudo systemctl disable --now kityz-orchestrator kityz-runner kityz-backup.timer kityz-health.timer kityz-browserd`, remove `/etc/systemd/system/kityz-*`, `/etc/sudoers.d/kityz-*`, `/etc/kityz`, `/srv/kityz`, `/var/lib/kityz*`, `/usr/local/lib/kityz`, and the users `kityz`, `kityz-agent`, `kityz-browser`.
- Windows: `wsl --unregister kityz` removes the agents' distro.

Settings reference: [CONFIG.md](CONFIG.md).
