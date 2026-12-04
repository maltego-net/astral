# Architecture

Astral is a small team of AI agents that lives on your own hardware. Each agent is a persona (name, role, character, memory, a pixel cat) on top of a swappable engine: the official **Claude Code** or **Codex** CLI, logged in with your own subscription. One app (web + PWA on the phone) is the board, the chat, the approvals inbox and a personal workspace (todos, calendar, notes).

## Pieces

```
   phone (PWA, push)            desktop browser / desktop app
            │                              │
            └──────────────┬───────────────┘
                           │  HTTPS + WebSocket (Tailscale serve or your reverse proxy)
                           ▼
   ORCHESTRATOR — Node.js + Fastify, the only stateful part
     task queue · engine limits · scheduler (brief, reminders) · approvals
     Web Push · agent message bus · Team MCP API · SQLite · vault access
        │                 │                         │
        │ WebSocket       │ unix socket             │ reads health.json
        ▼                 ▼                         ▼
   RUNNERS            BROWSERD (optional)      HEALTH COLLECTOR (optional)
   server and/or PC   Chromium for the robot    root, no network,
   start the CLIs     browser, own user         every 5 min
```

| Part | Code | Runs as | Notes |
|---|---|---|---|
| Orchestrator | `apps/orchestrator` | service user `kityz` | listens on `127.0.0.1:7420` only; owns the DB and the vault |
| Web app | `apps/web` | static files served by the orchestrator | React + Vite, PWA, cats on Canvas 2D, sounds via Web Audio |
| Runner | `apps/runner` | an unprivileged user (`kityz-agent` on Linux) or WSL on Windows | connects **out** to the orchestrator, starts `claude` / `codex`, never listens |
| Team MCP | `packages/team-mcp` | started by the engine CLI per run | stdio MCP server, a thin proxy: every call is checked by the orchestrator |
| Engines | `packages/engines` | inside the runner | adapters for Claude Code and Codex: one event stream, limits, usage |
| Robot browser | `apps/browserd` | user `kityz-browser` | headless Chromium with the owner's logins; agents see redacted snapshots only |
| Desktop app | `apps/desktop` | the user | Tauri shell + an always-on-top "island" for approvals |
| Shared types | `packages/core` | — | zod schemas, protocol, policy helpers, metrics catalog |
| Sprites | `packages/sprites` | — | cat sprite sheets, animation contract and checks |

**Principle:** agents keep no state. Tasks, statuses, history, limits, reminders and memory live in the orchestrator. An agent gets a task, works, reports.

## Profiles

- **single** — orchestrator and one runner on one Linux machine (or in WSL). Simplest; nothing runs while that machine sleeps.
- **server + PC** — the way Astral is meant to run: the orchestrator and a runner on a small always-on server (an old laptop or a mini PC), plus a runner on your PC that joins when the PC is on. Brief, reminders, approvals and pushes keep working at night; code tasks for folders on the PC wait until it connects.
- **runner** — a machine that only runs agents for someone else's orchestrator (token from that orchestrator).

See [INSTALL.md](INSTALL.md).

## A task, end to end

1. You (or Felix, the lead) create a task: assignee, title, target machine and repo.
2. The **scheduler** picks it when the assignee has no running job, an engine slot is free (`ENGINE_SLOTS`, one main + one fast lane per engine by default) and the engine is not limited. Daily caps per agent apply.
3. The orchestrator sends `job.start` to the runner of the target machine: prompt (persona + instructions + memory + handoff), engine, model tier, a **run token**.
4. The runner prepares a workspace — a fresh clone inside the WSL distro (Windows) or a git worktree — and starts the CLI with the engine's own sandbox: no network, no access to `~/.ssh`, the CLI configs, or the vault.
5. The CLI talks to **Team MCP** (`send_message`, `ask_boss`, `update_task`, `remember`, `vault_*`, …). Every call carries the run token; the orchestrator checks the persona's `tools:` block, rate limits and budgets, and records the call.
6. Every action the engine asks permission for goes through `policy.ts`: `allow` (edits in the workspace, git status/commit, project tests), `deny` (class A, writes outside the workspace, secrets, sudo, network tools, git remote/config) or `ask` → an **approval** card on your phone.
7. On exit the runner commits, brings the branch back (`git bundle` → temporary ref → gitleaks → `update-ref`), reports usage and the result. Limits move the task to the other engine with a **handoff** note.
8. Class A actions (push, deploy, delete, send, spend) are never done by an agent: it can only `request_approval`; after your "yes" Astral's own code does it (today: pushing the task branch).

## Approvals

Cards with the exact action, diff or screenshot. Grants are `once` (exactly this action) or `task` (this category until the task ends) and only lift `ask`, never `deny`. Approvals reach you as push notifications (Web Push urgency by kind, quiet hours, digests) and on the desktop island.

## Data

- **SQLite** (`node:sqlite`, plain SQL migrations in `apps/orchestrator/migrations`, all access in `db.ts`): tasks, jobs, events, messages, approvals, engine state, todos, calendar, money, memory index, activity stats. Nightly `VACUUM INTO` backup, 14 days.
- **Obsidian vault** (optional): long-term memory, notes, journal, documents. Agents never get the folder: they use `vault_*` tools, checked against **zones** (`config/vault-zones.yaml`): private zones (health, people) are invisible to agents, executable zones (`_System`, `CLAUDE.md`, `AGENTS.md`, `.obsidian`) are never written, everything else per persona (`read` / `write` / `append` / `propose` with a diff approval). Modes `readonly` → `propose-only` → `normal` let you connect a real vault step by step ([VAULT.md](VAULT.md)).
- **Memory** ([MEMORY.md](MEMORY.md)): typed memory items with importance and expiry, mirrored to `memory.md` in the vault; secrets, health and anything from a run that read a private zone are never stored.
- **Secrets**: `.env` only (0600). Calendar URLs and other secrets in the DB are encrypted with `SECRETS_KEY`.

## Life team

Sweden (life manager: todos, calendar, brief), Dave (documents and deadlines; numbers masked before the model sees the text; deadlines are calculated by code, not by the model), Bob (receipts, statements, weekly limits; never moves money). The morning brief and weekly review are assembled by code; the agent only writes a short intro, so the brief arrives even when engines are limited.

## Activity and health

`daily_stats` is filled from a catalog of metrics (`packages/core/src/metrics.ts`); System → Activity shows agents, waits ("why it stalled"), engines and limit forecasts, approvals, pushes, the robot browser and server health. The optional root health collector reads SMART, battery, units and Tailscale without network and writes one JSON file the orchestrator can only read ([ACTIVITY.md](ACTIVITY.md)).

## Security

Trust boundaries, what each component can and cannot reach, and known limits: [SECURITY-MODEL.md](SECURITY-MODEL.md).
