-- Dave (шаг 5.6): документы на разбор и сроки, которые он предлагает. Задачей срок становится только после моего Accept.
CREATE TABLE legal_documents (
  id             TEXT PRIMARY KEY,
  task_id        TEXT,
  attachment_id  TEXT,
  sha256         TEXT NOT NULL,
  name           TEXT NOT NULL,
  kind           TEXT NOT NULL,                    -- text | scan
  pages          INTEGER NOT NULL,
  text_json      TEXT,                             -- страницы после маскировки (только text)
  masked         INTEGER NOT NULL DEFAULT 0,       -- сколько номеров замаскировано
  original_path  TEXT,                             -- копия оригинала в vault (Home & Admin/Legal/Documents/…)
  note_path      TEXT,                             -- заметка разбора
  created_at     TEXT NOT NULL,
  reviewed_at    TEXT
);
CREATE INDEX legal_documents_sha ON legal_documents(sha256);

CREATE TABLE deadline_proposals (
  id               TEXT PRIMARY KEY,
  document_id      TEXT NOT NULL,
  note_path        TEXT,
  agent_id         TEXT NOT NULL,
  job_id           TEXT,
  title            TEXT NOT NULL,
  kind             TEXT NOT NULL,                  -- appeal | notice | payment | contract_end | renewal | response | other
  anchor_json      TEXT NOT NULL,
  rule_json        TEXT NOT NULL,
  roll             TEXT NOT NULL,
  dave_date        TEXT,
  calc_date        TEXT NOT NULL,
  safe_date        TEXT NOT NULL,
  explanation_json TEXT NOT NULL,
  quote            TEXT NOT NULL,
  page             INTEGER,
  confidence       TEXT NOT NULL,                  -- low | medium | high
  note             TEXT,
  flags            TEXT NOT NULL DEFAULT '',       -- mismatch,past,low
  status           TEXT NOT NULL DEFAULT 'pending', -- pending | accepted | rejected
  decided_date     TEXT,                           -- Accept: дата задачи (безопасная или моя)
  comment          TEXT,                           -- причина своей даты или отказа
  todo_id          TEXT,
  event_id         TEXT,
  created_at       TEXT NOT NULL,
  decided_at       TEXT
);
CREATE INDEX deadline_proposals_status ON deadline_proposals(status);
