# Third-party components

Astral is MIT-licensed. Everything below is used as a dependency and keeps its own license; nothing is copied into the source tree.

## Not MIT / ISC / BSD / Apache

| Component | Where | License | Note |
|---|---|---|---|
| `ical.js` | calendar subscriptions (orchestrator) | MPL-2.0 | used unmodified from npm; MPL is file-level copyleft and only covers changes to its own files |
| `web-push` | push notifications (orchestrator) | MPL-2.0 | same |
| `axe-core`, `@axe-core/playwright` | accessibility checks in UI tests (dev only) | MPL-2.0 | not shipped |
| `lightningcss` (+ platform binaries) | CSS build in Vite (dev only) | MPL-2.0 | not shipped |
| `@fontsource-variable/onest` | UI font | SIL OFL-1.1 | font files go into the web build unchanged |
| `@tauri-apps/api`, `@tauri-apps/cli` | desktop app | Apache-2.0 OR MIT | |
| Playwright (`playwright-core`) | robot browser `apps/browserd`, UI tests | Apache-2.0 | |
| Chromium (Playwright build) | robot browser on the server, downloaded at install time | BSD-3-Clause + licenses of Chromium components (chrome://credits) | not in the repo |
| whisper.cpp and Whisper models | offline voice input | MIT | downloaded by `scripts/whisper/setup.mjs`, not in the repo |
| Claude Code, Codex CLI | agent engines | their vendors' terms | not bundled: Astral starts the official CLIs installed and logged in by the user |

## Everything else

The other npm packages in `package-lock.json` (about 280) are MIT, ISC, BSD-2/3-Clause, Apache-2.0 or BlueOak-1.0.0. To re-check:

```
node -e "const l=require('./package-lock.json');for(const[p,v]of Object.entries(l.packages))if(p)console.log(v.license)" | sort | uniq -c
```

Rust crates of the desktop app (`apps/desktop/src-tauri/Cargo.lock`) come from the Tauri ecosystem and are MIT / Apache-2.0; check with `cargo about` or `cargo license` before a binary release.

## Art and sound

- Cat sprites, icons and animations were drawn for this project. A third-party pixel-art GIF served only as a style reference during art direction; it is not part of the repo.
- Sounds are synthesized in the browser (Web Audio); there are no sound files.
- React Bits and 21st.dev components were considered early on and are **not used**.
