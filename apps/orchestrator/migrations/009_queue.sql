-- Очередь и планировщик (шаг 3.1): запуск ждёт в jobs со статусом queued, движок и машину выбирает планировщик в момент старта.
-- У запуска в очереди engine и machine_id = '' (NOT NULL из 001 не снять без пересборки таблицы).
ALTER TABLE jobs ADD COLUMN lane TEXT NOT NULL DEFAULT 'main';   -- main — задачи; fast — чат
ALTER TABLE jobs ADD COLUMN want_engine TEXT;                    -- движок, выбранный вручную для этого запуска
ALTER TABLE jobs ADD COLUMN wait_code TEXT;                      -- machine_offline | engine_busy | engine_exhausted | paused | daily_cap
ALTER TABLE jobs ADD COLUMN wait_text TEXT;                      -- то же словами
CREATE INDEX jobs_status ON jobs(status, created_at);

-- Состояние движков: строки нет — движок ok.
CREATE TABLE engine_state (
  engine     TEXT PRIMARY KEY,
  state      TEXT NOT NULL,                 -- ok | low | exhausted
  reset_at   TEXT,
  reason     TEXT,
  source     TEXT NOT NULL,                 -- detector | manual
  updated_at TEXT NOT NULL
);

-- Настройки, которые переживают перезапуск (пауза планировщика).
CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Парковка: вопрос / одобрение не дождалось ответа за APPROVAL_WAIT_SECONDS, запуск отпущен, ответ продолжит задачу.
ALTER TABLE approvals ADD COLUMN parked_at TEXT;
