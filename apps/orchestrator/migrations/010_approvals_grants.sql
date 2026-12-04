-- Доска и одобрения (шаг 3.2): одобрения разрешений движка, гранты, возврат задачи с комментарием.
ALTER TABLE approvals ADD COLUMN task_id TEXT;
ALTER TABLE approvals ADD COLUMN class TEXT;       -- A | gray; NULL у вопросов
ALTER TABLE approvals ADD COLUMN category TEXT;    -- push | merge | delete | network | command | outside_workdir | ...
ALTER TABLE approvals ADD COLUMN reason TEXT;      -- зачем, словами агента
ALTER TABLE approvals ADD COLUMN scope TEXT;       -- once | task — ставится при одобрении
ALTER TABLE approvals ADD COLUMN fingerprint TEXT; -- хеш входа инструмента (для гранта once)
CREATE INDEX approvals_task ON approvals(task_id);

-- Разрешения владельца, которые политика проверяет до того, как спросить: once — ровно этот вход, task — категория до конца задачи.
CREATE TABLE grants (
  id          INTEGER PRIMARY KEY,
  task_id     TEXT NOT NULL,
  category    TEXT NOT NULL,
  fingerprint TEXT,                 -- NULL — вся категория (task)
  used        INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL
);
CREATE INDEX grants_task ON grants(task_id);

-- Комментарий владельца к запуску («Вернуть» с доски): уходит в промпт.
ALTER TABLE jobs ADD COLUMN note TEXT;
