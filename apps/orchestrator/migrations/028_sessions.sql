-- Сессии чата: отдельные разговоры владельца с моделью, без персоны агента. У каждой сессии скрытая задача chat-s-<id>
-- (держит запуски, события и одобрения). Группа — только название и место в списке.
CREATE TABLE session_groups (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  position   INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE sessions (
  id         TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL,                                          -- chat-s-<id>
  title      TEXT NOT NULL,
  group_id   TEXT REFERENCES session_groups(id) ON DELETE SET NULL, -- удаление группы выпускает сессии в «Без группы»
  engine     TEXT NOT NULL,                                          -- claude | codex
  model      TEXT NOT NULL,
  effort     TEXT NOT NULL,
  mode       TEXT NOT NULL DEFAULT 'edit',                           -- ask | edit | plan
  machine_id TEXT,
  repo_path  TEXT NOT NULL DEFAULT '',                               -- пусто — сессия без папки
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE session_messages (
  id         TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  role       TEXT NOT NULL,                                          -- user | assistant
  text       TEXT NOT NULL,
  job_id     TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX session_messages_session ON session_messages(session_id, created_at);

-- Поиск по тексту сообщений: пишется вместе с сообщением, как memories.
CREATE VIRTUAL TABLE session_search USING fts5(
  message_id UNINDEXED, session_id UNINDEXED, text,
  tokenize = 'unicode61'
);
