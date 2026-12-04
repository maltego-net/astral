-- Голос (шаг 6.1): только метрики распознавания, без текста и аудио (для дашборда 6.5).
CREATE TABLE voice_requests (
  id          TEXT PRIMARY KEY,
  at          TEXT NOT NULL,
  device      TEXT NOT NULL,           -- app | имя устройства из DEVICE_TOKENS
  duration_ms INTEGER NOT NULL,        -- длина записи
  engine      TEXT,                    -- машина раннера
  model       TEXT,
  language    TEXT,
  latency_ms  INTEGER,
  outcome     TEXT NOT NULL            -- ok | empty | timeout | offline | error
);
CREATE INDEX voice_requests_at ON voice_requests(at);
