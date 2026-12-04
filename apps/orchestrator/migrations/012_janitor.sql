-- Уборка (шаг 3.8): журнал удалений janitor. Только добавляет таблицу.
CREATE TABLE janitor_log (
  id      INTEGER PRIMARY KEY,
  at      TEXT NOT NULL,
  kind    TEXT NOT NULL,               -- workspace | branch | logs
  target  TEXT NOT NULL,               -- taskId, ветка или «jobs до <дата>»
  reason  TEXT NOT NULL,
  bytes   INTEGER,
  ok      INTEGER NOT NULL,
  error   TEXT
);
CREATE INDEX janitor_log_target ON janitor_log(kind, target);
