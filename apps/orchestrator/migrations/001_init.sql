-- Схема этапа 2 (раздел 8.1 PROJECT.md). Время — ISO-строки с offset.
-- Допустимые значения статусов проверяют zod-схемы @kityz/core, а не CHECK: один источник правды.

CREATE TABLE tasks (
  id             TEXT PRIMARY KEY,
  title          TEXT NOT NULL,
  details        TEXT NOT NULL DEFAULT '',
  assignee       TEXT NOT NULL,              -- 'me' или id агента
  status         TEXT NOT NULL,
  priority       TEXT NOT NULL,
  engine         TEXT,                       -- выбран вручную; NULL — решает роутер
  parent_id      TEXT REFERENCES tasks(id),
  target_machine TEXT,
  target_repo    TEXT,
  strong         INTEGER NOT NULL DEFAULT 0,
  due_at         TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE INDEX tasks_assignee_status ON tasks(assignee, status);
CREATE INDEX tasks_due_at ON tasks(due_at);

CREATE TABLE jobs (
  id          TEXT PRIMARY KEY,
  task_id     TEXT NOT NULL REFERENCES tasks(id),
  engine      TEXT NOT NULL,
  machine_id  TEXT NOT NULL,
  status      TEXT NOT NULL,                 -- queued | running | done | failed | cancelled | limit
  session_id  TEXT,
  summary     TEXT,
  error       TEXT,
  created_at  TEXT NOT NULL,
  started_at  TEXT,
  finished_at TEXT
);
CREATE INDEX jobs_task ON jobs(task_id);

CREATE TABLE events (
  id      INTEGER PRIMARY KEY,
  job_id  TEXT NOT NULL REFERENCES jobs(id),
  seq     INTEGER NOT NULL,
  at      TEXT NOT NULL,
  type    TEXT NOT NULL,
  payload TEXT NOT NULL,                     -- JSON AgentEvent
  UNIQUE (job_id, seq)                       -- повторный кадр раннера не дублирует событие
);

CREATE TABLE messages (
  id         TEXT PRIMARY KEY,
  thread     TEXT NOT NULL,                  -- 'team' или id агента
  author     TEXT NOT NULL,                  -- 'me' или id агента
  text       TEXT NOT NULL,
  task_id    TEXT REFERENCES tasks(id),
  created_at TEXT NOT NULL
);
CREATE INDEX messages_thread ON messages(thread, created_at);

CREATE TABLE reminders (
  id         TEXT PRIMARY KEY,
  text       TEXT NOT NULL,
  due_at     TEXT NOT NULL,
  repeat     TEXT,                           -- формат правила решим на шаге 2.7
  status     TEXT NOT NULL,                  -- pending | sent | done | cancelled
  created_at TEXT NOT NULL
);
CREATE INDEX reminders_due ON reminders(status, due_at);

CREATE TABLE machines (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  platform     TEXT NOT NULL,
  roots        TEXT NOT NULL,                -- JSON string[]
  engines      TEXT NOT NULL,                -- JSON EngineId[]
  online       INTEGER NOT NULL DEFAULT 0,
  last_seen_at TEXT
);
