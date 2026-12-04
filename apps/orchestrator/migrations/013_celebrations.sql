-- Особые анимации и пасхалки (шаг 4.5). Только добавляет.
ALTER TABLE tasks ADD COLUMN strong_reasons TEXT;   -- JSON-массив причин; NULL — ещё не оценивали

-- Праздники котов: один на задачу и вид; клиент подтверждает показ (shown_at).
CREATE TABLE celebrations (
  id         TEXT PRIMARY KEY,
  agent_id   TEXT NOT NULL,
  task_id    TEXT NOT NULL REFERENCES tasks(id),
  kind       TEXT NOT NULL,                  -- prey | role | zoomies
  reasons    TEXT NOT NULL,                  -- JSON-массив
  created_at TEXT NOT NULL,
  shown_at   TEXT,
  UNIQUE (task_id, kind)
);
CREATE INDEX celebrations_agent ON celebrations(agent_id, created_at);

-- Счётчики пасхалок: parade_streak, parade_last, zoomies:<agent> (ночь YYYY-MM-DD).
CREATE TABLE easter_state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
