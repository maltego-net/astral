# Activity

System → Activity: is the server healthy, who worked how much, why things stalled, how far each engine is from its limit, how you are doing against your budget, what the robot browser did. The old `#/limits` address leads here, to the Engines & limits section.

## Where the numbers come from

- **Metric catalog**: `packages/core/src/metrics.ts`. Each metric is described once: name, section, unit, breakdown, SQL. The screen, the CSV export, the agents' `activity_summary` tool and the "Activity: …" line in the weekly review all read from it.
- **`daily_stats`** stores daily totals: `day` (local date in `USER_TZ`), `metric`, `dim` (for example `agent=dev,status=done`), `value`.
- **When it is computed.** Every night after 00:20, yesterday and the day before are recomputed: the day before catches late totals and runs that cross midnight. A day is recomputed as a whole, `DELETE` then `INSERT` in one transaction, so recomputing gives the same result.
- **Today** is computed on the fly with the same SQL and never written to the table.
- **First start**: the whole history is backfilled in the background in 30-day batches; progress is shown on the screen.
- **Retention.** `daily_stats` is kept for 400 days. Raw tables are never touched or cleaned.
- **Which day counts.** A run belongs to the day it finished (`finished_at`), an event to its own time, a spend to the spend date.
- **Daylight saving.** A day is a local date: 25 October lasts 25 hours, the last Sunday of March 23.
- **An agent turn** is a tool call (events `reading` / `editing` / `running`), the same way engine adapters count `turns`.
- **Median and p90** are computed per day; for a period the screen shows the mean of the daily values. This is an approximation: an exact median over a period needs raw data, and the dashboard reads only `daily_stats`.

### New records where events happen

The `activity_log` table stores events that were not recorded anywhere before:

| kind | Written in | Why |
|---|---|---|
| `wait` | `db.jobs.setWait`, when the wait reason changes | `wait_code` is cleared when a run starts; without this log "Why it stalled" can't be rebuilt |
| `machine` | `db.machines.online / offline / allOffline` | runner offline on the day timeline |
| `pause` | `scheduler.setPaused` | queue pause on the day timeline |
| `take_control` | robot browser, when you take over a tab | Take control counter |
| `push` | `push.ts`: sent / urgent / deferred / sent as digest / error / subscription expired / skipped | Pushes section |
| `todo_moved` | `todos.patch`, when a due date moves later | "moved" |

Also added:
- `browser_sites.status_since`: since when a site has been in its current status (`logged_out` since …);
- the engine event `usage` (below).

### The `usage` event

- **Claude:** the runner takes `usage` and `total_cost_usd` from the final `result` in stream-json.
- **Codex:** takes `usage` from `turn.completed`.
- If there is no data or every number is zero, no event is created. No text is parsed, nothing is guessed.
- Cost is shown as "API equivalent, $": on a subscription it is not money spent.

## Metrics

### Team

| id | What | Unit | Breakdown | Over a period | Source |
|---|---|---|---|---|---|
| `jobs` | Runs | count | agent, status | sum | jobs, tasks |
| `work_min` | Working time | min | agent | sum | jobs, tasks |
| `job_median_min` | Median run (median) | min | agent | mean of days | jobs, tasks |
| `turns` | Turns (tool uses) | count | agent | sum | events, jobs, tasks |
| `tool_calls` | Team tool calls | count | agent | sum | tool_calls |
| `tool_top` | Top tools | count | tool | sum | tool_calls |
| `tool_denied` | Tool refusals | count | agent, reason | sum | tool_calls |
| `failed_reasons` | Why runs failed | count | agent, error | sum | jobs, tasks |
| `strong` | Strong tasks done | count | agent | sum | jobs, tasks |
| `vault_writes` | Vault writes | count | agent | sum | vault_audit |
| `vault_proposals` | Vault proposals decided | count | agent, status | sum | vault_proposals |
| `memory_new` | New memories | count | agent | sum | memory_items |
| `memory_used` | Memories used in prompts | count | agent | sum | memory_uses, jobs, tasks |
| `memory_forgotten` | Memories forgotten | count | agent | sum | memory_tombstones |
| `approvals_asked` | Questions and approvals | count | agent, kind | sum | approvals |

### Tasks & me

| id | What | Unit | Breakdown | Over a period | Source |
|---|---|---|---|---|---|
| `tasks_created` | Tasks created | count | for | sum | tasks |
| `tasks_closed` | Tasks closed | count | for | sum | task_completions, tasks |
| `todos_overdue` | My todos overdue at end of day | count | — | mean of days | tasks, task_completions |
| `todos_moved` | My todos moved later | count | — | sum | activity_log |
| `agent_task_median_min` | Agent task, created → done (median) | min | — | mean of days | tasks |
| `agent_task_p90_min` | Agent task, created → done (p90) | min | — | mean of days | tasks |
| `queue_wait_min` | Waiting in the queue | min | code | sum | activity_log, jobs |
| `approval_answer_median_min` | My answer to approvals (median) | min | — | mean of days | approvals |
| `approvals_expired` | Approvals expired unanswered | count | — | sum | approvals |

### Engines & limits

| id | What | Unit | Breakdown | Over a period | Source |
|---|---|---|---|---|---|
| `engine_jobs` | Runs | count | engine | sum | jobs |
| `engine_turns` | Turns | count | engine | sum | events, jobs |
| `limit_events` | Limit events | count | engine, type | sum | events, jobs |
| `tokens` | Tokens | tokens | engine, kind | sum | events, jobs |
| `cost_usd` | API equivalent | $ (API equivalent) | engine | sum | events, jobs |

### Money (Bob)

| id | What | Unit | Breakdown | Over a period | Source |
|---|---|---|---|---|---|
| `money_spent` | Spent · money | euro cents | category | sum | money_entries |
| `money_merchant` | Merchants · money | euro cents | merchant | sum | money_entries |
| `money_drafts` | Drafts for Bob · money | count | — | sum | money_entries |

### Robot browser

| id | What | Unit | Breakdown | Over a period | Source |
|---|---|---|---|---|---|
| `browser_steps` | Steps | count | site | sum | browser_steps |
| `browser_errors` | Errors | count | site | sum | browser_steps |
| `browser_denied` | Policy refusals | count | site | sum | browser_steps |
| `browser_tasks` | Runs with the browser | count | — | sum | browser_steps |
| `browser_session_min` | Browser time | min | — | sum | browser_steps |
| `browser_commit` | Final actions | count | outcome | sum | approvals, browser_steps |
| `take_control` | Take control | count | — | sum | activity_log |

### Pushes

| id | What | Unit | Breakdown | Over a period | Source |
|---|---|---|---|---|---|
| `pushes` | Pushes | count | kind, result | sum | activity_log |

**Money** (`money: true`):
- blurred on screen until you tap;
- in the CSV only with the "include money" checkbox;
- in `activity_summary` visible to Bob only.

The week, month and 8 weeks in the Money section use the same code as the Money screen, so the numbers match.

## Server health

### The `kityz-health` collector

- **How it runs.** A root timer, every 5 minutes. Source: `scripts/deploy/health-collect.mjs`. `server-setup.sh` installs a copy in `/usr/local/lib/kityz`, so root never executes code from `/srv/kityz`. That is why only a repeated `server-setup.sh` installs a new collector version; `update.sh` only reminds you.
- **Sandbox:**
  - no network (`RestrictAddressFamilies=AF_UNIX`, `IPAddressDeny=any`);
  - no arguments or input from the orchestrator;
  - `ProtectSystem=strict`, `ReadWritePaths=/var/lib/kityz/health`, `NoNewPrivileges`.
- **What it writes.** Atomically (tmp + rename), the file `/var/lib/kityz/health/health.json`, mode `0640 root:kityz`. The orchestrator only reads it: it needs no root, and sudoers was not extended.
- **What it collects.** Any field may be missing, then it is `null`:
  - uptime, load, RAM and swap, CPU temperature;
  - free space on `/` and on the data partition;
  - SMART (`smartctl -j`: health, Reallocated and Pending, power-on hours, temperature; ATA and NVMe);
  - battery;
  - units `kityz-orchestrator`, `kityz-runner`, `kityz-browserd`, `kityz-whisper`, `tailscaled`: state, restarts, down since when;
  - tailscale: online, own IPv4, whether serve is on;
  - security updates and whether a reboot is required;
  - whether time is synchronized (NTP).
- **What the orchestrator computes itself:**
  - age and size of the latest backup (`<data>/backups/kityz-*.db`);
  - runners;
  - calendars;
  - vault git sync;
  - age of `health.json`;
  - database and WAL size.
- **History.** Samples in `health_samples` are written every 5 minutes and kept for 14 days, then rolled up into hourly means kept for 180 days.

### Battery

- **Source**: `/sys/class/power_supply/BAT*`:
  - `status` and `capacity`;
  - wear = 100 − `energy_full` / `energy_full_design` (or `charge_*`);
  - `cycle_count`;
  - `temp`, if the kernel exposes it;
  - on AC power (`AC*/online`).
- **Charge limit**: `charge_control_end_threshold` or `health_mode` of the acer-wmi-battery driver (80 %).
- **Swelling can't be detected in software**: there is no sensor, and capacity and temperature don't reveal it. The card says so plainly. It also offers once to add a monthly recurring todo "Inspect the battery", only after you tap "Add".

### If the orchestrator itself is down

- The collector keeps in `state.json` since when a unit has not been `active`.
- If `kityz-orchestrator` has been down for more than 5 minutes, the collector starts `kityz-push-direct.service`, at most once every 6 hours.
- That service runs as `kityz` with network access: it reads the VAPID keys from `/etc/kityz/orchestrator.env` and the subscriptions from the database (read only) and sends one urgent push, "Astral is down".

## Alerts

Severity is defined only by the `RULES` table in `apps/orchestrator/src/activity/alerts.ts`.

| Rule | Threshold | Severity |
|---|---|---|
| Backup older than | 30 h / 48 h (no backups: 48+) | warn / **urgent** |
| Free disk space | < 15 % / < 5 % | warn / **urgent** |
| SMART not PASSED, Reallocated / Pending growing (against the 30-day minimum) | any growth | **urgent** |
| Unit not active (except the orchestrator, which has push-direct) | > 5 min | **urgent** |
| PC runner offline while tasks wait for it | > 30 min | warn |
| `health.json` older than | 15 min (no file: a "collector not installed" tile, not an alert) | warn |
| CPU temperature | > 85 °C for 10 min | warn |
| Battery temperature | > 45 °C / > 50 °C | warn / **urgent** |
| Battery wear increased | > 3 pp in 30 days | warn |
| Battery at 100 % on AC without a charge limit | > 7 days | info |
| Calendar with errors | > 24 h | warn |
| Vault git sync not `ok` or in conflict | > 24 h / conflict | warn |
| Robot browser site `logged_out` while an agent used it | — | info |
| Reboot required / security updates pending | > 7 days | info |
| Engine limit `exhausted` while tasks wait | — | info |
| Bob's weekly category limit exceeded | one alert per week per category | info |

**How they are checked:**
- rules are checked every 5 minutes;
- states: `open` → `resolved` (the condition is gone) or `snoozed` (Snooze 1 day / 7 days on the card, `POST /api/alerts/:id/snooze`);
- closed alerts stay in the history.

**Pushes:**
- sent only when an alert opens and when a snooze ends;
- go through `pushDecision`: during quiet hours only urgent gets through;
- per rule at most once every 12 hours, except an escalation to urgent, which is pushed right away;
- closing an alert sends no push.

**Backups live on the same disk**, and the tile says "same disk only". Off-server backups are an open question.

## API and agents

**Endpoints** (all behind the app token):
- `GET /api/activity?period=today|7d|30d|90d` (or `from` / `to`): totals, daily series, engines with the forecast, money;
- `GET /api/activity/health`: `health.json`, checks, alerts, samples for 7 days;
- `GET /api/activity/samples?days=14|180`;
- `GET /api/activity/stalled?day=`: the day timeline by hour;
- `GET /api/activity/jobs?agent=&status=&period=`;
- `GET /api/activity/export.csv?period=&section=&money=1`;
- `POST /api/alerts/:id/snooze`;
- `POST /api/activity/battery-todo`.

**WS events on `/ui`:** `alert.opened`, `alert.resolved`, `activity.recomputed`.

**The `activity_summary(period)` tool:**
- read only, text up to 1,500 characters;
- only Felix, Sweden and Bob have it;
- Felix and Sweden see no money, Bob sees only money.

**The limit forecast** is an estimate:
- how many turns usually fit into a limit window: the median of the last 10 windows, a window ends at `limit_reached` and lasts at most 5 hours;
- how many turns have been made since the last reset;
- the pace over the last 2 hours;
- with fewer than three windows, it shows "not enough history" instead.

**Demo data.** `npm run demo:activity` creates 90 days of made-up activity in `data/demo-activity.db`: a "bad day" yesterday, a backup alert, Telegram `logged_out`. Then `DB_PATH=data/demo-activity.db npm run dev:orchestrator`.
