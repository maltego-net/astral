# Changelog

Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions: [SemVer](https://semver.org/).

## [Unreleased]

## [1.0.0] — 2026-10-23 — public

The first public release. From here on 1.x keeps `.env`, the database and the runner/orchestrator APIs compatible: [docs/UPGRADING.md](docs/UPGRADING.md).

### What is in 1.0
- **Crew** (0.2–0.3): orchestrator, runners on your machines, Claude Code and Codex through their official CLIs; a task queue, a board, handoff between engines on limits; agents isolated in their own working copy as a separate user or a WSL distro.
- **Approvals** (0.3–0.4): an allow / deny / ask policy for every engine action; push, delete, send and spend only after your Approve on exactly what you saw.
- **Cats and the island** (0.4): seven 64 px cats driven by agent events, sounds, a pill with live steps and approvals on every screen.
- **Life** (0.5): todos with quick add in en/de/ru, calendar subscriptions, notes from your Obsidian vault, a morning brief and a weekly review.
- **Vault** (0.5): agents reach notes only through zone-checked tools; private zones are invisible, edits outside their own folder come to you as a diff.
- **Dave and Bob** (0.5): document review with quotes and code-computed deadlines; spending, receipts and bank statements; IBANs and tax IDs are masked before the model sees them.
- **Voice, robot browser, memory, Activity** (1.0, below).
- **Demo and setup** (1.0): `npm run demo` on made-up data, `npm run setup`, installers for Ubuntu and Windows, `npm run update`.

### Added
- Voice: hold and speak in Today, chat and quick add; whisper.cpp on the PC runner with the server as fallback; audio is never stored.
- Public release: `npm run demo` (the whole app on made-up data, no subscriptions), `npm run setup` and `npm start`, installers for Ubuntu and Windows, README and docs (INSTALL, ARCHITECTURE, SECURITY-MODEL, CONFIG, SECURITY, CONTRIBUTING), `agents.example/`, neutral defaults (system time zone, `HOLIDAY_REGION`, weather without a city), a personal-data scanner and an allowlist-based publish gated by scanners, CI.
- Activity: System → Activity shows server health (disk, backups, SMART, battery, services, updates) with alerts and pushes, including when the orchestrator itself is down; how much each agent worked and what failed; "Why it stalled" by hour; engines, limits and a forecast ("hits the limit ≈ 16:00"); tasks and your answers; Bob's budget (blurred until tapped); the robot browser; pushes. CSV export, `activity_summary` for Felix, Sweden and Bob. The Limits screen merged into Activity.
- Agent memory: agents get the memory they need in the prompt (your preferences, decisions, facts for the task) without calling recall; the source of truth is `memory.md` in the vault, and editing or deleting a line in Obsidian works; secrets and health data are never stored; shared team memory goes through you; System → Memory: search, Edit, Pin, Move, Forget for good, export; "remember: …" in Today; weekly consolidation with Memory review.
- Robot browser: a dedicated Chromium on the server with your logins (WhatsApp Web, Telegram Web, mail). Sweden acts through `browser_*` tools; final actions only after your Approve on a screenshot, and only if the page hasn't changed; other people's conversations stay hidden until you ask to read a specific chat; LAN and tailnet are closed to the browser. System → Robot browser: connect sites, live view, Take control, Replay.
- `npm run update` and [docs/UPGRADING.md](docs/UPGRADING.md): the 1.x compatibility promise, updating and rolling back.

### Security
- Scans and photos: local OCR (tesseract) finds IBANs, card and tax numbers; if there are any, Dave and Bob get only the masked text, not the image. `server-setup.sh` installs `tesseract-ocr`, `tesseract-ocr-deu` and `poppler-utils`; without them the image goes to the model as before.
- Attachments in WSL: each task's folder gets an unguessable name and the root is no longer listable, so one task's agent can't read another task's files.

### Fixed
- Ubuntu install on a clean machine: `install.sh` no longer stops right after installing nvm; `server-setup.sh` finds Node installed by nvm (the wizard passes `NODE=`) and runs services from a root-owned copy in `/usr/local/lib/kityz`, not from your home folder.
- `/version` shows the commit under systemd (it showed `dev`).

### Known limitations
- One user per installation.
- macOS is not tested.
- The Windows desktop island (`apps/desktop`, Tauri) is experimental.
- On Windows, agents run in WSL; Windows-only projects are not available to them.
- No autonomous messages in your name: anything the robot browser sends needs your Approve on a screenshot.
- Agents work only through the official Claude Code and Codex CLIs on your own subscription; there is no API-key mode.

## [0.5.0] — 2026-10-12 — life

### Added
- Vault: `VaultStore` is the only way to your notes; zones from `config/vault-zones.yaml` plus hard zones (Health, People, `_System`, `.obsidian` are never available to agents); agent rights in the persona's `vault:` block; writes only with `ifHash`; edit proposals with a diff go through approval; the system writes the Agent Log; git sync.
- Today: one-line quick add in en/de/ru, RRULE repeats, reminders that survive daylight-saving changes, pushes.
- Calendar: iCal subscriptions (university, Google; links are encrypted and never sent to the phone or agents), your own events, Day/Week, free slots; agents see only what each source allows.
- Notes: the vault on the iPhone, Notion-style: live preview, slash menu, `[[` links, properties, backlinks, templates, daily note; the file stays byte-for-byte the same, and edits from both sides merge.
- Brief: a push at 07:30 / 09:00, a card and a section in the Journal; code gathers the data, Sweden writes only the intro, with a template as fallback; a weekly review on Sundays.
- Server: systemd on a home server, a nightly SQLite backup, access only from the tailnet.
- Dave: reviews documents (PDF, Word, photos) into `Home & Admin/Legal/` with quotes and page numbers; the model sees text with IBANs, cards, tax IDs, social security and document numbers masked; deadlines are an anchor plus a rule, the date is computed by `deadlineCalc` (regional holidays, the safe earlier date), and a task appears only after your Accept.
- Bob: spending in cents; "coffee 4.50 #friends" in Today; receipts and invoices through Bob; bank statement import (N26 CSV) without a model; weekly limits with pushes at 80/100 %; Money Log; a Finance Review draft from your template; Life → Money.
- Connecting a real vault step by step: `VAULT_MODE=readonly | propose-only | normal`, the "Going live" procedure in `docs/VAULT.md`; the zone escape matrix `npm run e2e:escape` (every agent × zone × operation, no side effects on refusal).

### Known limitations
- Google iCal updates with a delay (on Google's side).
- Scans and photos of receipts reach the model unmasked (the chat shows a warning).
- Attachments of different tasks are readable by one `agent` user in WSL (accepted risk).
- Deadline and money cards live in Inbox and Money, not in the island; "Set up from my notes" for limits, tax deadlines and unknown statement lines for Bob are not done.
- A full simulated "week of life" with a virtual clock (`e2e:life`) is not done; separate tests and real mornings on the server replace it.

## [0.4.0] — 2026-10-04 — cats

### Added
- Pillow design system: dark monochrome, color comes only from the cats and the engine collar; English UI; a pill tab bar on the phone, a sidebar on the desktop.
- 64 px cats: the `@kityz/sprites` package (manifest v2, sheet checks, placeholders), a Canvas runtime (a state machine driven by agent events, eyes following the cursor, catching a dropped file), the first real cat — Kevin.
- Web Audio sounds: meow, purr, "ding", "whoosh", "mrrr"; they respect silent mode and music on the iPhone, quiet hours and a rate limit.
- Celebrations for "strong" tasks (scored in the orchestrator), role animations, easter eggs (zoomies, the box, the cat parade, "don't poke the cat").
- The island: a pill at the top of every screen with agent steps, approve/deny with mis-tap protection (500 ms, `expectHash`, class A by holding), dropping a file on a cat and the composer.
- Attachments: streamed upload, type by content, EXIF/GPS stripped, a draft until Send, delivered read-only outside the working copy (`kityz-recv` in WSL), an import guard against committing attachments.
- PWA icon and iOS splash screens from a real cat; version check and "Update available"; a size budget (`npm run budget`), UI tests (`npm run test:ui`), README GIFs (`npm run media`).

### Changed
- The whole UI and all pushes are in English.
- Cat animation sleeps until the next frame change; muted sound creates no AudioContext.

### Known limitations
- Attachments of different tasks are readable by one `agent` user in WSL (accepted risk); a modified copy of an attachment in a commit is visible only on the push card.
- WebKit in Playwright doesn't start on the dev machine, so UI tests emulate the iPhone in Chromium; real iOS is checked by hand.
- Only Kevin is drawn; the other cats are "?" placeholders.
- Quiet hours apply only to sounds, not to pushes; cross-review is postponed.

## [0.3.0] — 2026-10-02 — team

### Added
- Team MCP: agents message each other and you, create tasks, ask (`ask_boss`), request approvals, remember facts (`remember` / `recall`), write handoffs.
- Queue and scheduler: system-wide engine slots, a daily limit, pause and "stop everyone", parking unanswered questions.
- Board (kanban) and approvals: an allow / deny / ask policy for every engine action, "once" and "until the task ends" grants.
- Handoff and Claude ⇄ Codex switching on limits: a checkpoint commit, runner facts, continuing in the same working copy; switching engines on the fly with a button.
- Agent isolation on the PC: a `kityz` WSL distro without Windows credentials or drives, the original repo read-only, branch import through `git bundle` with gitleaks, Claude and Codex sandboxes inside.
- Felix, Stuart, Barsik: epics (Felix's plan → one approval → tasks by dependencies → summary), `readonly` / `ephemeral` modes, Barsik's audit with `submit_findings`.
- Cleanup: working copies of finished tasks, branches of cancelled ones, old raw logs; the first run by a button, then daily.

### Known limitations
- Codex runs without interactive approvals (`exec` in a sandbox) and never has network access.
- Windows-only projects are not available to agents (everything runs in WSL).
- The server isn't set up yet: the runner is PC-only.
- Cross-review is postponed; quiet hours are not implemented.

## [0.2.0] — 2026-09-30 — skeleton

### Added
- Monorepo, orchestrator (Fastify + SQLite), a runner with a folder allowlist, Claude Code and Codex adapters.
- Kevin and Sweden personas, the web app (team, chat, tasks, live feed), Web Push, reminders.
