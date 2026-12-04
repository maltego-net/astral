-- Робот-браузер (6.2): шаги агентов в браузере (таймлайн и Replay, 14 дней), статусы подключённых сайтов,
-- итог финального действия после одобрения (что увидит агент).
CREATE TABLE browser_steps (
  id      TEXT PRIMARY KEY,
  task_id TEXT,
  job_id  TEXT,
  agent   TEXT NOT NULL,
  at      TEXT NOT NULL,
  tool    TEXT NOT NULL,
  site    TEXT,
  target  TEXT,              -- роль и имя элемента, текст browser_type (мои сообщения), не ввод владельца
  result  TEXT NOT NULL,     -- ok | denied: … | error: …
  shot    TEXT               -- файл скриншота (0600) или NULL
);
CREATE INDEX browser_steps_task ON browser_steps(task_id, at);
CREATE INDEX browser_steps_at ON browser_steps(at);

CREATE TABLE browser_sites (
  site         TEXT PRIMARY KEY,
  status       TEXT NOT NULL,  -- connected | logged_out | disconnected
  checked_at   TEXT,
  connected_at TEXT
);

ALTER TABLE approvals ADD COLUMN outcome TEXT;
