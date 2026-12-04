-- Инструменты команды (шаг 3.3): кто поставил задачу, журнал вызовов, память агентов, handoff.
ALTER TABLE tasks ADD COLUMN created_by TEXT;        -- 'me' или id агента; NULL у старых задач
ALTER TABLE tasks ADD COLUMN created_in_job TEXT;

-- Каждый вызов инструмента команды: разрешён или нет и почему.
CREATE TABLE tool_calls (
  id      INTEGER PRIMARY KEY,
  job_id  TEXT NOT NULL,
  agent   TEXT NOT NULL,
  tool    TEXT NOT NULL,
  input   TEXT NOT NULL,                  -- кратко, до 300 символов
  result  TEXT NOT NULL,                  -- allowed | denied
  reason  TEXT,
  at      TEXT NOT NULL
);
CREATE INDEX tool_calls_job ON tool_calls(job_id, id);

-- Память агентов: FTS5 (есть в node:sqlite, кириллица ищется без учёта регистра).
CREATE VIRTUAL TABLE memories USING fts5(
  id UNINDEXED, agent UNINDEXED, note, tags, job_id UNINDEXED, created_at UNINDEXED,
  tokenize = 'unicode61'
);

-- Handoff задачи (раздел 4.3): каждая запись — новая версия.
CREATE TABLE handoffs (
  task_id    TEXT NOT NULL,
  version    INTEGER NOT NULL,
  job_id     TEXT NOT NULL,
  agent      TEXT NOT NULL,
  content    TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, version)
);
