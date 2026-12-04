-- Today (шаг 5.2): мои todo — строки tasks (assignee = 'me') с местными датой и временем в USER_TZ, повтором RRULE
-- и списком; история выполнений повторяющихся; напоминания привязываются к задаче; настройки и отложенные пуши в БД.
-- Перевод старых tasks.due_at → due_date/due_time делает код при старте (нужен часовой пояс, в SQL его нет).

ALTER TABLE tasks ADD COLUMN due_date TEXT;                                -- YYYY-MM-DD в USER_TZ
ALTER TABLE tasks ADD COLUMN due_time TEXT;                                -- HH:MM; NULL — весь день
ALTER TABLE tasks ADD COLUMN repeat TEXT;                                  -- подмножество RRULE
ALTER TABLE tasks ADD COLUMN repeat_from TEXT NOT NULL DEFAULT 'schedule'; -- schedule | completion
ALTER TABLE tasks ADD COLUMN list TEXT NOT NULL DEFAULT 'inbox';
ALTER TABLE tasks ADD COLUMN completed_at TEXT;
CREATE INDEX tasks_me_due ON tasks(assignee, status, due_at);

-- Выполнения (в т. ч. вхождения повторяющихся): «сделано сегодня», бриф 5.5, undo переката (prev — снимок до него).
CREATE TABLE task_completions (
  id              INTEGER PRIMARY KEY,
  task_id         TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  occurrence_date TEXT,
  completed_at    TEXT NOT NULL,
  prev            TEXT NOT NULL                                            -- JSON: срок и статус до выполнения
);
CREATE INDEX task_completions_task ON task_completions(task_id, completed_at);
CREATE INDEX task_completions_at ON task_completions(completed_at);

ALTER TABLE reminders ADD COLUMN task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE;
ALTER TABLE reminders ADD COLUMN offset_min INTEGER;                       -- NULL — абсолютное время
ALTER TABLE reminders ADD COLUMN urgent INTEGER NOT NULL DEFAULT 0;
CREATE INDEX reminders_task ON reminders(task_id);

-- Старые правила 2.7 → RRULE (минутные — не чаще раза в 15 минут).
UPDATE reminders SET repeat = CASE
  WHEN repeat = 'daily' THEN 'FREQ=DAILY'
  WHEN repeat = 'weekly' THEN 'FREQ=WEEKLY'
  WHEN repeat = 'weekdays' THEN 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR'
  WHEN repeat GLOB 'every [0-9]*m' THEN 'FREQ=MINUTELY;INTERVAL=' || max(15, CAST(substr(repeat, 7, length(repeat) - 7) AS INTEGER))
  WHEN repeat GLOB 'every [0-9]*h' THEN 'FREQ=HOURLY' || CASE WHEN CAST(substr(repeat, 7, length(repeat) - 7) AS INTEGER) > 1 THEN ';INTERVAL=' || CAST(substr(repeat, 7, length(repeat) - 7) AS INTEGER) ELSE '' END
  WHEN repeat GLOB 'every [0-9]*d' THEN 'FREQ=DAILY' || CASE WHEN CAST(substr(repeat, 7, length(repeat) - 7) AS INTEGER) > 1 THEN ';INTERVAL=' || CAST(substr(repeat, 7, length(repeat) - 7) AS INTEGER) ELSE '' END
  ELSE repeat
END
WHERE repeat IS NOT NULL;

-- Настройки (тихие часы и т. п.) — в существующей таблице settings (009), ключи notify.*.

-- Пуши, отложенные до конца тихих часов или из-за лимита частоты; уходят одним дайджестом.
CREATE TABLE push_outbox (
  id          INTEGER PRIMARY KEY,
  tag         TEXT,
  kind        TEXT NOT NULL,                                               -- approval | job | agent | other
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,
  url         TEXT,
  flush_after TEXT NOT NULL,                                               -- не раньше этого момента
  created_at  TEXT NOT NULL
);
CREATE INDEX push_outbox_flush ON push_outbox(flush_after);
