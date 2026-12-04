# Vault: how agents work with your notes

Agents never see the vault as a folder. The only way in is `VaultStore` in the orchestrator: `vault_*` tools for agents and REST `/vault/*` for the app. Every agent read and every change is audited (System → Vault), and every agent change is a line in `AI/Logs/Agent Log.md`.

## Zones

Zones follow the vault layout (`config/vault-zones.yaml`): `inbox`, `career`, `projects` (`Career/Projects`), `money`, `admin` (`Home & Admin`), `legal` (`Home & Admin/Legal`), `learning`, `ventures`, `journal`, `logs` (`AI/Logs/*.md`, append only), `wiki`, `agent_home` (`AI/Agents/<id>`), `archive`. When zones overlap, the more specific one wins. A file outside every zone is `other`: yours only.

Hard zones are built into the code and cannot be opened by editing the YAML:
- `health`, `people` — **private**: no reading, searching or proposing for agents;
- `templates`, `system` (`_System/`, `CLAUDE.md`, `AGENTS.md`, `Home.md`, `START HERE.md`) — **executable**: agents never write or propose here;
- `hidden` (`.obsidian/`, `.git/`, `.trash/`, `graphify-out/`) — invisible to everyone.

## Giving an agent access

A block in `agents/<id>/persona.yaml` plus the tools in `tools.allow`:

```yaml
vault:
  read: [inbox, journal, admin]   # read (and search)
  write: [agent_home]             # write without approval — usually only its own folder
  append: ['logs:Money Log']      # append a line to one specific log
  propose: [inbox, journal]       # edits go through your approval, with a diff
```

Defaults (`agents.example/`):
- **Sweden** (life): read `inbox, journal, admin, projects`, write `agent_home`, propose `inbox, journal`.
- **Dave** (legal): read `admin, legal`, write `legal, agent_home`, propose `admin, inbox`.
- **Bob** (accounting): read `money`, write `agent_home`, propose `money, inbox`.
- **Felix, Kevin, Markiza, Barsik**: read `projects`, write `agent_home`.

`Home & Admin/Legal/`: Dave's review notes are named `YYYY-MM-DD <Counterparty> – <Doc title>.md` (frontmatter `type: source`, `doc_type`, `counterparty`, `doc_date`, `status`, `original`, `deadlines`, `reviewed_by: dave`; sections Summary, Key points, Risks, Deadlines, What to do, Recommend, Draft reply (not sent), Source), with an index in `Legal MOC.md` and originals in `Documents/` (stored by the orchestrator, `src:legal-intake`). The orchestrator maintains the lines under `## Deadlines`.

Money: the system writes `AI/Logs/Money Log.md` lines when you press Accept (`- 2026-10-06 18:20 · spend · 23.40 € groceries — REWE (solo) · src:bob`; a bank import is one line). The `Money/YYYY-MM Finance Review.md` draft is a proposal from Bob; invoices go to `Money/Documents/YYYY/` (stored by the orchestrator).

A grant on `health`, `people`, `templates`, `system`, `hidden`, `other` or an unknown zone makes the persona fail to load. Only the system writes `Agent Log`.

## What is never allowed

- Agents deleting or moving files (`delete` and `move` are yours only, from the app; deleting moves to `.trash/`).
- Overwriting without `ifHash`: on a mismatch the answer is 409 with the current content.
- Paths with `..`, absolute paths, symlinks or junctions.
- Writing to `.obsidian/`, `_System/`, `CLAUDE.md`, `AGENTS.md` — that is executable code and instructions for other agents.

Limits per agent run: ≤ 200 reads and searches and ≤ 2 MB of text; ≤ 20 writes and proposals.

## Astral sections in your notes

The system (never an agent) writes into your notes **only between markers**; everything outside them is never touched, not even a byte:

| Markers | Where | What |
|---|---|---|
| `%% kityz:brief:start %%` … `%% kityz:brief:end %%` | `Journal/YYYY-MM-DD.md`, after the H1, before the first `##` | Morning brief: intro, weather, schedule, tasks, deadlines |
| `%% kityz:weekly:start %%` … `%% kityz:weekly:end %%` | `Journal/Weekly Reviews/GGGG-[W]WW Review.md`, after the H1 | "Week in numbers"; ratings, Wins and "Next week" are yours and stay empty |

Regenerating changes only the text between the markers. The write is `VaultStore.write` with `ifHash` as `system`, plus an `Agent Log` line with `src:brief`; on a conflict it retries once, then logs `skipped:conflict`. Remove the markers and the next brief inserts the section again.

## Going live with a real vault

`VAULT_MODE` in `/etc/kityz/orchestrator.env`:

| Mode | What is allowed |
|---|---|
| `readonly` | Nobody writes: not agents (writes and proposals are refused with "vault is read-only"), not the system (the brief has no Journal section, no Agent Log), not Notes (read only). git: pull only |
| `propose-only` | Agents write only through proposals, even in their own zones (memory goes to the database only); the system writes as usual. git: pull only |
| `normal` | As designed |

Steps:
1. Tag the vault repo: `git tag pre-kityz-YYYYMMDD && git push --tags`.
2. Point `VAULT_PATH` at the real vault with `VAULT_MODE=readonly`, then `sudo systemctl restart kityz-orchestrator`. For a day, use search, the brief and Notes; watch System → Vault (audit) and the warnings in the journal (`journalctl -u kityz-orchestrator | grep -i vault`).
3. `VAULT_MODE=propose-only` for 2–3 days: every agent write goes through your Accept in the Inbox.
4. `VAULT_MODE=normal`.
5. Roll back at any time: `VAULT_MODE=readonly` and a restart, then `git reset --hard pre-kityz-YYYYMMDD` in the vault, by hand.

On start with a vault, the journal shows warnings (not refusals) for: obsidian-git together with `VAULT_GIT=sync`, Templater installed, files > 1 MB in agent zones, a mode other than `normal`.

Zone escape check: `npm run e2e:escape` runs every agent × every zone × read / write / append / propose through the real tools; a refusal leaves no files, proposals, approvals or log lines.

## Git

- **PC:** `VAULT_GIT=off` (default): obsidian-git handles git.
- **Server:** `VAULT_GIT=sync`: the orchestrator commits 2 minutes after writes, and every 10 minutes runs `pull --rebase` and push (never `--force`) with a deploy key for the vault repo only (`VAULT_GIT_SSH_KEY`). On a conflict the remote version keeps its name, yours is saved next to it as `<name> (conflict kityz YYYY-MM-DD HHmm).md`, and you get a push "both versions kept".

## Sandbox

`npm run vault:sandbox` creates `../vault-sandbox` (made-up content with the same layout) and `../vault-sandbox-remote.git`. To try it, set `VAULT_PATH=<sandbox path>` in `.env` and restart the orchestrator. Connect a real vault only after the sandbox checks pass.
