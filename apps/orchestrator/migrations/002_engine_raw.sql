-- Сырой хвост вывода CLI для неудачных запусков (failed/limit): по нему уточняем детектор лимитов.
CREATE TABLE engine_raw (
  id         INTEGER PRIMARY KEY,
  job_id     TEXT NOT NULL REFERENCES jobs(id),
  engine     TEXT NOT NULL,
  exit_code  INTEGER,
  tail       TEXT NOT NULL,                  -- последние ~200 строк stdout+stderr, до 64 КБ
  created_at TEXT NOT NULL
);
CREATE INDEX engine_raw_job ON engine_raw(job_id);
