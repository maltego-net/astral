-- Отложенный старт с доски: задача агента встаёт в очередь не раньше этого момента (ISO), потом поле очищается.
ALTER TABLE tasks ADD COLUMN start_at TEXT;
CREATE INDEX tasks_start_at ON tasks (start_at) WHERE start_at IS NOT NULL;
