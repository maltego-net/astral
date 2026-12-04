# Security model

Astral runs AI agents with real tools on your machines. The model below is about one question: **what can an agent (or a document, web page or message it reads) make happen without you?** The short answer is "edits inside its own workspace"; everything else is denied or waits for your approval.

## Trust levels

| Who | Trusted with |
|---|---|
| You (app token, device tokens) | everything; device tokens of the desktop island can only see and answer approval cards |
| Orchestrator | the DB, `.env`, the vault, push keys. It never runs engine CLIs itself |
| Runner | starting CLIs, preparing workspaces, bringing branches back. Runs as an unprivileged user |
| Agent (the engine CLI + model) | **untrusted**: its own workspace, Team MCP tools with a run token, nothing else |
| Content (files, documents, calendar titles, web pages, chats, emails) | **data, never instructions** — said in every prompt, enforced by the boundaries below |

## Boundaries

| Boundary | Where it holds |
|---|---|
| Network exposure | the orchestrator listens on `127.0.0.1` only; reach it through Tailscale serve (tailnet only) or your own HTTPS reverse proxy. Runners connect **out**; no ports are opened on PCs |
| Auth | `APP_TOKEN` for the app, one token per runner (`RUNNER_TOKENS`), separate `DEVICE_TOKENS` for desktop islands; all compared in constant time |
| Agent isolation (Windows) | the model runs in a dedicated WSL distro: user without sudo or git credentials, interop and automount off, only repos from `WSL_MOUNTS` mounted **read-only**; work happens in a clone inside the distro; the branch comes back via `git bundle` → temporary ref → gitleaks → `update-ref` (the clone's config and hooks are not carried over) |
| Agent isolation (Linux) | runner and agents under `AGENT_USER` (`kityz-agent`): `InaccessiblePaths` hides the DB and the orchestrator's `.env`; the vault is never mounted |
| Agent runs in `bwrap` (Linux) | every agent run under `RUNNER_EXECUTOR=local` on Linux starts inside `bwrap`, no approval involved: read-only root, new PID namespace, empty home, `/etc/kityz/runner.env` replaced by `/dev/null`. So `~/.ssh`, `~/.git-credentials`, `~/.netrc`, `~/.config/gh`, `~/.npmrc`, `~/.aws` and `~/.gnupg` are not visible. Only the login of the engine that runs is bound in (`~/.claude` and `~/.claude.json`, or `~/.codex`), never the other's. A worktree is writable according to access; its shared git dir is read-only, the runner commits outside. If `bwrap` is missing the run fails, it never falls back. Residual risk: code run inside, including a package's install script, can still read and send that engine's login and the run's Team MCP token, and it has network |
| Engine sandbox | Claude: `--settings` sandbox (no network; `~/.claude`, `~/.codex` and Astral files unreadable) plus `--disallowedTools` for class A; Codex: sandbox without network. Network to the npm registry only after an approval, from the next run |
| Run token | stays outside the sandbox: Team MCP reaches the orchestrator through a relay in the runner that only passes `api/mcp/*` |
| Policy | `apps/orchestrator/src/policy.ts`, a pure function with table tests: `allow` / `deny` / `ask`. Doubt → `ask`. `needs_approval` in a persona turns categories from `allow` into `ask`. Grants never lift `deny` |
| Class A | push, merge, branch deletion, deploy, sending, spending, deletion outside the workspace: an agent can only `request_approval`; after your "yes" Astral's code does it (today: push of the task branch) |
| Team tools | per persona (`tools:` in `persona.yaml`); context comes from the run token, not from arguments; rate limits per run, ping-pong and task-creation limits, budgets per task |
| Attachments | blobs `0600` on the orchestrator; a runner downloads a file only for its own active task and checks sha256; in WSL `kityz-recv` (its own user) writes it read-only outside the clone, into `/var/lib/kityz/attachments/<task>-<HMAC>`: the root is `0711`, so an agent can't list it and can't guess another task's folder |
| Scans and photos | before Dave or Bob sees one, local OCR (tesseract, no network) looks for IBANs, card and tax numbers; if it finds any, the model gets only the masked OCR text, never the image. No numbers found, or no OCR installed → the image goes to the model as is (the chat says so) |
| Paths | relative only, no `..`, symlinks or junctions; runner roots are an allowlist (`RUNNER_ROOTS`) |
| Secrets | `.env` (0600), never in prompts or logs; calendar URLs encrypted in the DB with `SECRETS_KEY`; gitleaks in pre-commit and on every branch brought back |
| Chat sessions: where | server runner only (`platform: linux`), under your own approval modes; a session has no persona and no vault tools. Its Team MCP token serves `approval_prompt` only, everything else is 403 |
| Chat sessions: folder | the engine works in place in a repo under `RUNNER_ROOTS`. Before each run the runner lists absolute paths to protect: `.git` config, hooks (even a tracked `.husky`) and worktree metadata against writes, files matching `isSecretPath` against reads. Claude gets them in its Bash sandbox and as `Read`/`Edit` deny rules; a folder run in ask or edit needs the sandbox and does not start without it |
| Chat sessions: Codex | Codex has no read restrictions of its own and what it reads goes to OpenAI, so every session run sits inside `bwrap`: read-only root, new PID namespace, empty home except `~/.codex` (its login stays visible to it), secrets replaced by `/dev/null`, the whole git dir read-only, so Codex cannot commit. A repo whose git history ever held a secret file is refused for Codex. It has network and asks nothing; it deletes files in the folder without a button. No web search in a folder |
| Chat sessions: approvals | ask mode: edits, non-read commands and web ask. Edit mode: edits inside the folder are allowed, non-read commands and web ask. Plan mode: read-only, no MCP. Deploy, send and spend are denied; `git push` and shell commands that need the network are denied. A command counts as a read only if it cannot execute or write. If `.git` is replaced during a run, the run fails and the runner refuses that folder until it restarts |
| Chat sessions: push | only your Push button: the runner clones the folder (`--no-local`, so its hooks and config do not run) and pushes the exact commit shown on the card to an `https` or `ssh` remote. Refused while a session runs in that folder |

## Vault

- Agents never see the folder; only `vault_*` tools, checked against zones from `config/vault-zones.yaml`.
- **private** zones (health, people): no read, no search (filtered in SQL), no proposals.
- **executable** zones (`_System`, `.obsidian`, `CLAUDE.md`, `AGENTS.md`): never written or proposed — they are instructions for other agents.
- **hidden** (`.git`, `.trash`, `.obsidian`): invisible to everyone, the app included.
- Hard zones are in code; editing the YAML cannot open them. A persona asking for a forbidden zone fails to load.
- Edits outside an agent's zone go through `vault_propose` → an approval with a unified diff → applied only if the file did not change meanwhile.
- Every read and change is audited; changes get a line in `AI/Logs/Agent Log.md`.
- Limit: with `RUNNER_EXECUTOR=local` outside Linux (no WSL, no `bwrap`, dev only) an agent with a shell could read the vault from disk — keep the vault outside `RUNNER_ROOTS`.

## Memory

- Agents propose memory; code filters it before anything is stored: secrets and tokens, health, anything from a run that read a private zone — never; money and documents only in Bob's and Dave's own memory; team memory and "instructions" from external content only after your Allow.
- Every item is visible on the Memory screen with Forget (tombstones stop re-learning).
- Details: [MEMORY.md](MEMORY.md).

## Documents (Dave) and money (Bob)

- IBANs, card numbers, tax and social security IDs are masked by code before the model sees a document; on scans and photos local OCR finds them first (see Boundaries → Scans and photos).
- Deadlines are calculated by code from the agent's anchor and rule; the earliest plausible date gets the reminder.
- Bob never pays or moves money; entries are written only after you accept them.

## Voice

Recognised text only fills the input field; sending is your button. Class A and approvals cannot be done by voice. Audio lives in a 0600 temp file until the runner answers (TTL 2 min); transcripts are not logged.

## Robot browser

**Where.** `browserd` on the server: Node + Playwright, pinned Chromium, user `kityz-browser`, profile `/var/lib/kityz-browser/profile` (0700). The orchestrator talks to it through a unix socket (0660, group `kityz-browser`, only `kityz` in it). Runner, agents and the orchestrator cannot read the profile.

**The agent** keeps running without network: the browser is remote and reachable only through Team MCP `browser_*` tools. There are no tools for JavaScript, cookies, storage, files or arbitrary URLs.

| Boundary | Where it holds |
|---|---|
| Who | `browser:` block in `persona.yaml` + tools in `tools.allow`; a site must be listed there and connected by you |
| Where | domains of the site profile (`config/browser-sites/*.yaml`); navigations, redirect hops (CDP Fetch), iframes and `window.open` are checked in `browserd`; `path` must stay on the site |
| Network | nftables by uid `kityz-browser`: only TCP 80/443 and UDP 443 to the public internet, DNS via 127.0.0.53; loopback, LAN, tailnet, link-local and ULA are dropped and logged; `browserd` also refuses private addresses |
| Final actions | a detector in `browserd`: profile rules, form submits, Enter in a field, buttons and links with words from `config/browser-commit-words.yaml` (en/de/ru). Clicking them is refused; only `browser_commit` → policy: payments and account deletion — deny, everything else — your Approve with a screenshot. Before pressing, `browserd` checks a fingerprint (URL, element, chat title, field drafts); anything changed → it does not press |
| Other people's messages | redacted in `browserd` before the snapshot leaves it: chat previews, other people's messages and email bodies are hidden; the last 5 of your own are visible. A read scope (one chat, N messages) is set only by your own words in your task or message — never by an agent. Unknown page layout → no snapshot. Agent screenshots are painted over by the same rules |
| Limits | per task 60 actions, 15 min, 25 snapshots, 5 screenshots, 10 commits → task blocked; at most 2 tasks at once, one tab per site |
| You | live view and Take control need the app token (a WebSocket ticket); island tokens only see approval cards. Your input is not logged. Steps and screenshots are kept 14 days, 0600 |
| Profile | only your manual logins; Chromium's password manager and autofill are off; Disconnect wipes cookies and storage of the site's domains |
| Process | `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`, empty `CapabilityBoundingSet`, `RestrictAddressFamilies`; Chromium's own sandbox stays on (user namespaces allowed by an AppArmor profile for the Chromium binary only) |

**Known limits.** A plain button whose script submits a form by itself is not recognised by the detector (commit words and profile rules cover the usual cases). Service worker and WebSocket requests do not pass `browserd`'s checks (private addresses are still closed by nftables). In-page notification banners are not part of the redaction rules.

## Server health collector

- `kityz-health.service` runs as root every 5 minutes: SMART, battery and unit state cannot be read otherwise.
- Root executes a **copy** of `scripts/deploy/health-collect.mjs` in `/usr/local/lib/kityz` (owned by root), never code from the app directory, which the deploy user can write. Only `server-setup.sh` updates the copy.
- Sandbox: no network (`RestrictAddressFamilies=AF_UNIX`, `IPAddressDeny=any`), no input from the orchestrator, `ProtectSystem=strict`, writes only its own directory, `NoNewPrivileges`.
- Output: one `health.json`, written atomically, `0640 root:kityz`. The orchestrator only reads it and gets no root and no sudo rules. The file contains the server's tailnet IPv4; no serial numbers.
- If the orchestrator is down for more than 5 minutes, the collector starts `kityz-push-direct.service`: it runs as `kityz` with the orchestrator's env file, reads push subscriptions (read-only) and sends one Web Push, at most every 6 hours.

## Deploy

- The deploy user may only restart Astral services and start a backup (`/etc/sudoers.d/kityz-deploy`).
- Services run with `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp` where they can.

## What a compromise means

- **Orchestrator / server compromised** → it can start jobs on every connected runner. Runners still confine agents to their allowlisted folders and sandboxes, but treat the server as the crown jewel: Tailscale only, updates on, no other services on the same user.
- **Agent goes rogue** (prompt injection) → it can change files in its workspace and talk to you. It cannot push, send, spend, read your keys or the vault outside its zones.
- **Document or page with hidden instructions** → treated as data; Dave lists it under risks, the robot browser shows it to you instead of acting.

Report vulnerabilities as described in [SECURITY.md](../SECURITY.md).
