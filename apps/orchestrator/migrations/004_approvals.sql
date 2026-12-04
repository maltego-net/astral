-- Вопросы (ask_boss) и запросы одобрения (request_approval) агентов владельцу.
CREATE TABLE approvals (
  id          TEXT PRIMARY KEY,
  job_id      TEXT NOT NULL REFERENCES jobs(id),
  agent       TEXT NOT NULL,
  kind        TEXT NOT NULL,                  -- question | approval
  text        TEXT NOT NULL,                  -- вопрос или действие
  details     TEXT,
  options     TEXT,                           -- JSON string[] вариантов ответа
  status      TEXT NOT NULL,                  -- pending | answered | approved | denied | expired
  answer      TEXT,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  answered_at TEXT
);
CREATE INDEX approvals_status ON approvals(status, created_at);
