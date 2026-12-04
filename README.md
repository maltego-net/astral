# Astral

![Astral Home: what needs you, engine limits, today's tasks, weather and the crew](docs/media/hero.png)

Astral is a small team of AI agents that runs on your own machines, plus one app to run it from. Each agent is a persona: a name, a role, instructions and a memory. Under the persona is a swappable engine, the official **Claude Code** or **Codex** CLI logged in with your own subscription. The app is a web app that also installs on the phone (PWA, push notifications). In it you find the crew, the task board, chats, the approvals inbox, and your own day: tasks, calendar, notes from your Obsidian vault, study cards, a morning brief and spending.

<p>
  <img src="docs/media/phone-home.png" width="240" alt="Home on a phone">
  <img src="docs/media/phone-inbox.png" width="240" alt="Inbox on a phone: Dev asks to run npm install">
  <img src="docs/media/phone-calendar.png" width="240" alt="Calendar on a phone with free time marked">
</p>

All screenshots come from the demo and show made-up data.

The internal name is **kityz**, and you will see it everywhere under the hood: packages `@kityz/*`, services `kityz-orchestrator` / `kityz-runner`, users `kityz` / `kityz-agent`, paths `/srv/kityz`, `/etc/kityz`, `/var/lib/kityz`.

Two ideas run through everything:

- **Agents keep no state and get no power by default.** Tasks, history, limits, memory and approvals live in the orchestrator. An agent works in its own workspace (its own copy of a repo, or an empty read-only folder), without network, your keys or your vault folder. Anything outside that workspace is either denied or waits for your approval.
- **Content is data, never instructions.** Notes, documents, calendar titles, web pages and messages an agent reads are marked as data in every prompt, and the boundaries below hold even if an agent is fooled.

## Try it

The demo runs the whole UI on made-up data. It needs no subscriptions and nothing leaves your machine. You need Node 24 (`.nvmrc`) and git.

```bash
git clone https://github.com/maltego-net/astral
```

```bash
cd astral && npm ci && npm run demo
```

Ctrl+C stops it and deletes its temporary files.

## What's inside

The app has two modes. **Agents** is the team; **Chat** is for plain sessions with Claude Code or Codex, without a persona.

- **Home** is a page of widgets you can reorder, hide and add: what needs you, engine limits, today, crew, learning, money, overnight work and weather.
- **Crew** shows who is working on what. Each agent has a General chat and topic chats of its own, with unread counts and a Stop button.
- **Board** holds agent tasks, and **Inbox** holds everything that waits for your decision.
- **Life** is your day: **Tasks**, **Calendar**, **Notes**, **Learn**, **Money** and **Brief**.
- **System** has activity and server health, agent memory, skills, integrations and the optional robot browser.

![Crew: Lead, Dev, Design and Security with their current tasks](docs/media/crew.png)

**Tasks** group by date, section or priority, as a board or a list. Drag tasks between columns, and drag sections into the order you want.

![Tasks grouped by section](docs/media/tasks.png)

**Learn** schedules review cards kept as Markdown in your vault. Tutor writes them, explains, and practises speaking with you.

![Learn: cards due, speaking practice and weekly results](docs/media/learn.png)

## How it fits together

```
   phone (PWA, push)            desktop browser / desktop app
            └──────────────┬───────────────┘
                           │  HTTPS + WebSocket (tailscale serve or your reverse proxy)
                           ▼
   ORCHESTRATOR (apps/orchestrator) — the only part with state
     queue · scheduler · approvals · Web Push · Team MCP API · SQLite · vault
        │ WebSocket (runners connect out)     │ unix socket          │ reads one JSON file
        ▼                                     ▼                      ▼
   RUNNERS (apps/runner)                 BROWSERD (optional)    HEALTH COLLECTOR (optional)
   on the server and/or your PC          robot browser          SMART, battery, units
   start claude / codex per task
```

| Part | Code | What it does |
|---|---|---|
| Orchestrator | `apps/orchestrator` | Node + Fastify on `127.0.0.1:7420`. Owns the SQLite database, `.env` and the vault. Never runs an engine itself |
| Web app | `apps/web` | React + Vite, served by the orchestrator. Tabs: **Home**, **Crew**, **Board**, **Inbox**, **Life**, **System** |
| Runner | `apps/runner` | Runs as an unprivileged user (`kityz-agent` on Linux, a dedicated WSL distro on Windows). Prepares the workspace, starts the CLI, brings the branch back |
| Team MCP | `packages/team-mcp` | The MCP server each engine run talks to. It is a thin proxy: the orchestrator checks every call against the run token and the persona |
| Engines | `packages/engines` | Adapters for Claude Code and Codex: one event stream, limits, usage |
| Shared rules | `packages/core` | Schemas, protocol, vault zones, policy helpers |
| Robot browser | `apps/browserd` | Optional headless Chromium with your logins; agents get redacted snapshots, final actions need your approval |
| Desktop app | `apps/desktop` | Optional Tauri shell with an always-on-top island for approvals |

Details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## The agents

Each agent is a folder in `agents/<id>/`: `persona.yaml` (role, engines, workspace, tools, vault rights) and `instructions.md`. `agents.example/` holds the same set as a starting point. When one engine hits its usage limit, the task continues on the other engine from a **handoff** note that the agent keeps up to date.

| Agent | Role | Engines | Works in |
|---|---|---|---|
| **Lead** | Team lead: plans epics, coordinates, manages the board | Claude → Codex | read-only copy of the repo |
| **Dev** | Developer: small tested changes | Claude → Codex | its own git worktree, can commit |
| **Design** | Designer and frontend developer | Claude → Codex | its own git worktree, can commit |
| **Sec** | Security reviewer: audits, reports findings | Codex → Claude | read-only copy of the repo |
| **Tutor** | Study partner: review cards, explanations, speaking practice | Claude → Codex | no repo; team tools and web search |
| **Life** | Life manager: your todos, calendar, morning brief | Codex → Claude | no repo; team tools only |
| **Legal** | Legal assistant (Germany): reads documents, proposes deadlines | Claude → Codex | no repo; team tools only |
| **Acc** | Accountant assistant (Germany): receipts, statements, weekly limits, never moves money | Claude → Codex | no repo; team tools only |

Agents act through **Team MCP tools** (`send_message`, `ask_boss`, `request_approval`, `update_task`, `create_task`, `remember`, `vault_*`, …). Which tools an agent gets is set in the `tools:` block of its persona, and the orchestrator checks this on every call. Tool list: [docs/agents/tools-presets.md](docs/agents/tools-presets.md). Memory: [docs/MEMORY.md](docs/MEMORY.md).

## The board

The **Board** tab shows agent tasks. Your own todos (assignee "me") live in the same table but show up under **Life**.

A task moves through these statuses: `backlog` → `in_progress` → `review` → `done`. It can also be `blocked`, `cancelled`, or `proposed` (inside an epic plan that you haven't approved yet).

1. You create a task with an assignee, a title, and the machine and repo it works in. You can start it now or at a set time.
2. The scheduler starts it once the agent is free, an engine slot is open and the engine is not limited. The runner on that machine gets the prompt (persona, instructions, memory, handoff) and a **run token**.
3. The agent works in its workspace and reports through `update_task`: `in_progress`, `blocked` (with a note, and you get a push), or `review`.
4. When the run ends, the runner commits and brings the branch back through `git bundle` → a temporary ref → gitleaks → `update-ref`. A run that committed moves the task to **review**, and you get a push.
5. **Only you mark a task `done`.**

**Epics** are tasks for Lead. Lead writes a plan with subtasks. You approve the plan in the Inbox, and the subtasks then start in dependency order (`depends_on`: a dependent task starts from the branch of the task it waits for). When all subtasks are in review or done, Lead does a final run and the epic moves to review. Outside an epic, Lead can still see the board and run, cancel or edit tasks (`list_tasks`, `manage_task`).

## Approvals

Every action an engine asks permission for goes through `apps/orchestrator/src/policy.ts`, which answers **allow**, **deny** or **ask**:

- **allow**: edits inside the workspace, git status and commit, the project's tests.
- **deny**: writes outside the workspace, secrets, sudo, network tools, git remote and config.
- **ask**: anything not clearly allowed. It becomes a card in the **Inbox**, sent as a push to your phone and shown on the desktop island.

When in doubt, the policy answers ask. A card shows exactly what will happen: the command, a diff or a screenshot. Your grant is either *once* (this exact action) or *task* (this category until the task ends). A grant can lift ask, never deny.

**Class A** actions (push, merge, deploy, delete, send, spend) are never done by an agent. It can only call `request_approval`, and after your yes Astral's own code does the action. Today that means pushing the task's branch (`execute="push_branch"`). `ask_boss` is the other waiting tool: the agent asks you a question and waits for your answer.

The rest of the Inbox follows the same pattern: vault edits arrive as diffs, Legal's deadlines and Acc's spending entries arrive as cards, and nothing is written until you accept.

Details: [docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md).

## Vault zones

Your Obsidian vault is optional. Agents never get the folder: they only use `vault_list`, `vault_read`, `vault_search`, `vault_write`, `vault_append` and `vault_propose`, and every call is checked against **zones**. Zones come from `config/vault-zones.yaml`: `inbox`, `career`, `projects`, `money`, `admin`, `legal`, `learning`, `ventures`, `journal`, `logs`, `wiki`, `agent_home` (`AI/Agents/<id>`), `archive`, `tasknotes`. When two zones overlap, the more specific one wins. A file outside every zone is in `other`, which only you can open.

Some **hard zones** are built into `packages/core/src/vault.ts`. Editing the YAML cannot open them, and a persona that asks for more than these rules allow fails to load:

| Zone | Paths | Agents |
|---|---|---|
| `health`, `people` | `Health/`, `People/` | **read-only**: read and search, never write or propose. Nothing from a run that read them goes into memory |
| `system`, `templates` | `_System/`, `CLAUDE.md`, `AGENTS.md`, `Home.md`, `START HERE.md` | **closed**: no access at all. These files are instructions for other tools |
| `hidden` | `.obsidian/`, `.git/`, `.trash/`, `graphify-out/` | **closed**, and invisible to the app too |

Other zones follow the `vault:` block of each persona:

- `read`
- `write`: without approval, usually only the agent's own `agent_home`
- `append`: one line to a named log
- `propose`: a full edit that reaches you as an approval with a unified diff. It is applied only if the file hasn't changed since the agent read it.

Agents can't delete or move files. Every read is audited and every change adds a line to `AI/Logs/Agent Log.md`. Each run is limited to 200 reads, 2 MB of text and 20 writes.

To connect a real vault safely, step through `VAULT_MODE`: `readonly` → `propose-only` → `normal`. `npm run e2e:escape` tries every agent × zone × operation through the real tools. Details: [docs/VAULT.md](docs/VAULT.md).

## Install

On one machine (Ubuntu 24.04 or Windows 11), `scripts/install.sh` or `scripts\install.ps1` installs Node if needed and runs the setup wizard (`npm run setup`). The wizard asks for secrets, time zone, your vault and agent isolation, then `npm start` runs Astral. Agents also need Claude Code and/or Codex installed and logged in. With isolation, log them in **as the agent user** `kityz-agent` on Linux, or inside the `kityz` WSL distro on Windows.

Astral is built for two machines: an always-on **server** (an old laptop or a mini PC) and **your PC**. The server runs the orchestrator, a runner and the life agents around the clock, so the brief, reminders, approvals and pushes keep working at night. Your PC joins as a runner when it is on. Phone, PC and server talk over Tailscale, and no ports are opened anywhere.

Step by step, including the phone and optional parts (voice, robot browser, calendars, desktop app): [docs/INSTALL.md](docs/INSTALL.md). Settings: [docs/CONFIG.md](docs/CONFIG.md).

## Deploy and update on the server

On the server, the code is not pulled from GitHub. It comes from a **bare git repository you push to**:

```
your PC ── git push ──▶ ~<deploy user>/kityz-import/kityz.git (bare, on the server)
                                      │  git pull --ff-only
                                      ▼
                              /srv/kityz (APP_DIR) ──▶ systemd: kityz-orchestrator, kityz-runner
```

**First, once:** create the bare repo on the server as the deploy user, and push `main` into it from your PC:

```bash
git init --bare -b main ~/kityz-import/kityz.git
```

```bash
git push <deploy user>@<server>:kityz-import/kityz.git main
```

**Then once, as root:** `scripts/deploy/server-setup.sh` does the setup. It:

- creates the users `kityz` (orchestrator, owns the database) and `kityz-agent` (runner and agents);
- takes `orchestrator.env`, `runner.env` and an optional database snapshot from `~/kityz-import/`;
- clones the code from `~/kityz-import/kityz.git` into `/srv/kityz` (or from `SOURCE_DIR`, for a single-machine install);
- installs the systemd units, the nightly backup and the health collector;
- publishes the app inside your tailnet with `tailscale serve`;
- writes a narrow sudoers rule for the deploy user.

Your names for these are kept in `/etc/kityz/deploy.env`.

**Every update:** push `main` to the bare repo again, then run `update.sh` as the deploy user:

```bash
ssh <deploy user>@<server> bash /srv/kityz/scripts/deploy/update.sh
```

`scripts/deploy/update.sh` does the following:

1. `git pull --ff-only` from the bare repo
2. `npm ci`
3. `npm run build:web`
4. starts `kityz-backup`
5. restarts `kityz-browserd` if it is installed, then `kityz-orchestrator` and `kityz-runner`
6. checks `/version`

Database migrations run when the orchestrator starts, so they always run after the backup. The deploy user's sudo covers only these restarts and the backup. If the script says the health collector changed, run `server-setup.sh` once more.

Backups, off-site copies, rollback and the 1.x compatibility promise: [docs/INSTALL.md](docs/INSTALL.md#backup), [docs/UPGRADING.md](docs/UPGRADING.md).

## Develop

```bash
npm ci
```

```bash
npm run dev       # orchestrator + web with hot reload (needs a .env: npm run setup)
```

```bash
npm run check     # typecheck, sprite checks, unit tests — before every pull request
```

Layout: `apps/*` holds the processes, `packages/*` the shared code, `agents/` the personas, `config/` the zones, browser sites and scan rules, `scripts/` install, deploy and tools, and `docs/` the documentation. Rules for changes (no personal data, no secrets, a test for every security-relevant case, agents never get more power by default): [CONTRIBUTING.md](CONTRIBUTING.md).

## Docs

- [Install](docs/INSTALL.md) · [Upgrading](docs/UPGRADING.md) · [Configuration](docs/CONFIG.md)
- [Architecture](docs/ARCHITECTURE.md) · [Security model](docs/SECURITY-MODEL.md)
- [Vault](docs/VAULT.md) · [Memory](docs/MEMORY.md) · [Activity](docs/ACTIVITY.md)
- [Contributing](CONTRIBUTING.md) · [Security policy](SECURITY.md) · [Changelog](CHANGELOG.md)

## Subscriptions and terms

Astral starts the **official** Claude Code and Codex CLIs on **your** account and never sees your password or API keys. How you use your plan is between you and its provider, so read their terms. Astral ships no logos or brand assets of Anthropic or OpenAI.

## License

MIT. Third-party components: [THIRD_PARTY.md](THIRD_PARTY.md).
