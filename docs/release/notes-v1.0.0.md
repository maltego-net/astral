Astral is a small team of AI agents that runs on your own machines, plus your day in one app.

- Eight agents, each a pixel cat with a role, run on the official **Claude Code** and **Codex** CLIs on your own subscription; when one hits its limit, the task moves to the other.
- Agents work isolated: their own copy of the repo, a separate user or WSL distro, no access to your keys or browser.
- Push, delete, send and spend happen only after you approve exactly what you saw.
- Your Obsidian vault is their memory, behind zones: private folders stay invisible to them.
- Todos, calendar, notes, a morning brief, document review (Dave) and spending (Bob), learning (Tutor) in one PWA, plus offline voice.

![The crew at work](https://raw.githubusercontent.com/maltego-net/astral/v1.0.0/docs/media/crew.png)

## Try it

No subscriptions, made-up data, nothing leaves your machine (Node 24 and git):

```
git clone https://github.com/maltego-net/astral && cd astral
npm ci
npm run demo
```

## Docs

[Install](https://github.com/maltego-net/astral/blob/v1.0.0/docs/INSTALL.md) · [Security model](https://github.com/maltego-net/astral/blob/v1.0.0/docs/SECURITY-MODEL.md) · [Upgrading](https://github.com/maltego-net/astral/blob/v1.0.0/docs/UPGRADING.md) · [Changelog](https://github.com/maltego-net/astral/blob/v1.0.0/CHANGELOG.md)

## Known limitations

- One user per installation.
- macOS is not tested; the Windows desktop island is experimental.
- On Windows, agents run in WSL.
- No autonomous messages in your name: anything the robot browser sends needs your Approve.
- Agents work only through the official CLIs on your own subscription.

## Thanks

Built on Fastify, React, Vite, Playwright, Tauri, whisper.cpp, ical.js, web-push and many more: [THIRD_PARTY.md](https://github.com/maltego-net/astral/blob/v1.0.0/THIRD_PARTY.md).
