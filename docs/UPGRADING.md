# Upgrading

## What 1.x promises

From `v1.0.0` until `2.0.0`:

- **`.env` stays compatible.** No key is removed or renamed without a migration step in `npm run setup`, which rewrites your `.env` and keeps the old values.
- **Database migrations only go forward,** and every update path backs the database up before they run. There are no down migrations: rolling back means restoring that backup (below).
- **The runner and orchestrator APIs don't break.** A 1.x runner works with any 1.x orchestrator, so the server and your PC can be updated on different days.

Anything that breaks one of these waits for 2.0 and gets its own section in [CHANGELOG.md](../CHANGELOG.md).

## How to update

Read the [CHANGELOG](../CHANGELOG.md) entry for the new version first.

**`npm start` install** (PC, or a server without services):

```bash
npm run update     # git pull --ff-only, npm ci, database backup, web build
npm start          # migrations run here
```

The backup lands next to the database: `data/backups/kityz-YYYY-MM-DD.db` (14 days are kept).

**Server with systemd services** (`server-setup.sh`), as the deploy user:

```bash
bash /srv/kityz/scripts/deploy/update.sh   # pull, npm ci, web build, backup, restart
```

If it prints `health collector changed` or `scan OCR (1.0) is not installed`, run `sudo bash scripts/deploy/server-setup.sh` once more. Backups are in `/var/lib/kityz/backups/`.

**Runner on another machine:** `npm run update` there too (it skips the web build), then restart it. Update the server first.

## Rolling back

1. Stop Astral (`Ctrl+C` on `npm start`, or `sudo systemctl stop kityz-orchestrator kityz-runner`).
2. Check out the previous version: `git checkout v1.x.y && npm ci && npm run build:web`.
3. If the new version ran migrations, put the backup back: copy `backups/kityz-YYYY-MM-DD.db` over `kityz.db`, and delete `kityz.db-wal` and `kityz.db-shm` next to it.
4. Start again.

Anything written after the backup (tasks, memory, spending) is lost in step 3; your vault is a separate git repo and is not affected.
