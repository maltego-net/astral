# Security policy

## Reporting a vulnerability

Please report privately through **GitHub → Security → Report a vulnerability** (private security advisory) on this repository. Do not open a public issue.

Include what you found, how to reproduce it, the version (`/version` in the app or `package.json`) and the install profile (single / server + PC / runner). You should get an answer within a week.

## In scope

- An agent, a document, a web page, a chat message or a calendar entry making Astral do something without the owner's approval: push, send, spend, delete, read secrets, leave the workspace or the allowed vault zones.
- Bypassing approvals, the action policy (`apps/orchestrator/src/policy.ts`), vault zones, memory filters, the robot browser's redaction or commit detection.
- Authentication: app, runner and device tokens; the Team MCP run token.
- Privilege problems in `scripts/deploy/*` (systemd units, sudoers, the root health collector).
- Secrets leaking into logs, prompts, memory, the vault or the published repo.

## Out of scope

- Issues that need an already compromised server or owner account.
- The engines themselves (Claude Code, Codex) and their sandboxes — report those to their vendors; tell us if Astral configures them wrongly.
- Running with `RUNNER_EXECUTOR=local` (no isolation, documented as dev only).
- Missing hardening that does not lead to a concrete attack.

How the boundaries are meant to work: [docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md).
