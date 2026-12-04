# Contributing

Thanks for wanting to help the cats.

## Dev setup

```
git clone https://github.com/maltego-net/astral && cd astral
npm ci
npm run demo          # the whole UI on made-up data, no subscriptions needed
npm run dev           # orchestrator + web with hot reload (needs a .env: npm run setup)
```

Node version: `.nvmrc`. Windows works; agent isolation there needs WSL2 (`scripts/wsl/setup.ps1`).

## Before a pull request

```
npm run check         # typecheck, sprite checks, unit tests
npm run build:web && npm run budget
```

UI changes: `npm run test:ui` and a screenshot at 390 px in the PR.

**How `main` works here.** Development happens in the author's own repository; `main` periodically gets a single `Release vX.Y.Z` commit from it. Pull requests are reviewed and squash-merged as usual, then carried back into that repository with you as the author, so the next release keeps your change.

## Rules

- **No personal data.** No real names, addresses, IPs, hostnames, paths like `C:\Users\you`, account numbers, emails or screenshots of real data — in code, tests, fixtures or docs. Use `example.com`, `192.0.2.x`, `Alex`. CI runs `node scripts/scan-personal.mjs --generic-only`.
- **No secrets.** `.env` is ignored; gitleaks runs in pre-commit (`git config core.hooksPath .githooks`).
- Security-relevant code (`policy.ts`, vault zones, memory filters, `browserd`, deploy scripts) needs a test for the new case.
- Keep changes small and in the style of the surrounding code. Comments in the code base are in Russian for now; new comments may be in English.
- Agents never get more power by default: a new tool starts in `ask` or behind an approval.

## Commits

Short imperative subject, optionally prefixed with the area (`web:`, `runner:`, `browserd:`), body explaining why. One logical change per commit.

## Good first issues

- **A new cat animation** — sprites live in `packages/sprites`, the animation contract and checks in `packages/sprites/src/contract.ts` (`npm run sprites:check`).
- **A new role** — a persona in `agents.example/<id>/` (`persona.yaml` + `instructions.md`), tools from `docs/agents/tools-presets.md`.
- **A translation** — UI strings, quick-add parsing (en / de / ru today), commit words for the robot browser (`config/browser-commit-words.yaml`).

Security issues: see [SECURITY.md](SECURITY.md), not the issue tracker.
