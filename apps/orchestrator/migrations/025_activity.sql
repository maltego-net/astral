-- Дашборд Activity (6.5): дневные итоги метрик (каталог — packages/core/src/metrics.ts), журнал событий, которые раньше
-- нигде не писались (ожидание в очереди, раннер онлайн/офлайн, пауза, Take control, отправка пушей), сэмплы здоровья
-- сервера, тревоги. Сырые таблицы не меняются и не чистятся.
CREATE TABLE daily_stats (
  day    TEXT NOT NULL,              -- YYYY-MM-DD, USER_TZ
  metric TEXT NOT NULL,              -- id из каталога
  dim    TEXT NOT NULL DEFAULT '',   -- 'agent=dev', 'engine=claude,type=limit_reached'
  value  REAL NOT NULL,
  PRIMARY KEY (day, metric, dim)
);

-- kind: wait (subject — job, detail — wait_code), machine (online | offline), pause (on | off),
-- take_control (subject — вкладка), push (subject — kind пуша, detail — sent | urgent | deferred | digest | failed | gone | dropped),
-- todo_moved (subject — задача)
CREATE TABLE activity_log (
  id      INTEGER PRIMARY KEY,
  at      TEXT NOT NULL,
  kind    TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  detail  TEXT NOT NULL DEFAULT ''
);
CREATE INDEX activity_log_kind ON activity_log(kind, at);
CREATE INDEX activity_log_subject ON activity_log(subject, at);

-- числовые поля health.json и проверок оркестратора: каждые 5 мин 14 дней, потом часовые средние 180 дней
CREATE TABLE health_samples (
  at     TEXT NOT NULL,
  hourly INTEGER NOT NULL DEFAULT 0,
  json   TEXT NOT NULL
);
CREATE INDEX health_samples_at ON health_samples(at);

-- key — правило и предмет ('disk:/', 'unit:kityz-runner', 'money:groceries:2026-10-12'); открыта не больше одной на key
CREATE TABLE alerts (
  id            TEXT PRIMARY KEY,
  rule          TEXT NOT NULL,
  key           TEXT NOT NULL,
  severity      TEXT NOT NULL,       -- info | warn | urgent
  text          TEXT NOT NULL,
  status        TEXT NOT NULL,       -- open | snoozed | resolved
  opened_at     TEXT NOT NULL,
  resolved_at   TEXT,
  snoozed_until TEXT,
  pushed_at     TEXT
);
CREATE INDEX alerts_status ON alerts(status, key);

-- с какого момента сайт в нынешнем статусе (logged_out с …)
ALTER TABLE browser_sites ADD COLUMN status_since TEXT;
UPDATE browser_sites SET status_since = coalesce(checked_at, connected_at);

-- пересчёт дня читает сырые таблицы по времени
CREATE INDEX IF NOT EXISTS events_at ON events(at);
CREATE INDEX IF NOT EXISTS tool_calls_at ON tool_calls(at);
CREATE INDEX IF NOT EXISTS jobs_finished ON jobs(finished_at);
