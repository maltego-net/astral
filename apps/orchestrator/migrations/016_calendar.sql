-- Календарь (шаг 5.3): подписки iCal только на чтение (ссылка — секрет, хранится зашифрованной), их развёрнутые
-- вхождения в окне −30…+180 дней, мои события на RRULE-подмножестве 5.2, скрытые события подписок, напоминания событий.

CREATE TABLE calendar_sources (
  id                   TEXT PRIMARY KEY,
  name                 TEXT NOT NULL,
  kind                 TEXT NOT NULL,                              -- uni | personal | other
  url_enc              TEXT NOT NULL,                              -- AES-256-GCM (SECRETS_KEY), base64 iv.tag.data
  url_hint             TEXT NOT NULL,                              -- calendar.google.com/…a1b2 — для показа
  agent_visibility     TEXT NOT NULL,                              -- full | busy | hidden
  default_reminder_min INTEGER,                                    -- «за N минут до каждой пары»; NULL — нет
  enabled              INTEGER NOT NULL DEFAULT 1,
  etag                 TEXT,
  last_modified        TEXT,
  last_ok_at           TEXT,
  last_error           TEXT,                                       -- без URL
  error_count          INTEGER NOT NULL DEFAULT 0,
  warning              TEXT,                                       -- например, обрезка по лимиту вхождений
  next_fetch_at        TEXT,
  created_at           TEXT NOT NULL
);

CREATE TABLE calendar_occurrences (
  id            INTEGER PRIMARY KEY,
  source_id     TEXT NOT NULL REFERENCES calendar_sources(id) ON DELETE CASCADE,
  uid           TEXT NOT NULL,
  recurrence_id TEXT,                                              -- исходное начало вхождения повторяющегося
  start_at      TEXT NOT NULL,                                     -- UTC ISO
  end_at        TEXT NOT NULL,
  all_day       INTEGER NOT NULL DEFAULT 0,
  start_date    TEXT NOT NULL,                                     -- местные (USER_TZ), конец включительно
  end_date      TEXT NOT NULL,
  title         TEXT NOT NULL,
  location      TEXT,
  description   TEXT,                                              -- без HTML, ≤ 2000; агентам не уходит
  status        TEXT,
  transp        TEXT
);
CREATE INDEX calendar_occurrences_range ON calendar_occurrences(start_at, end_at);
CREATE INDEX calendar_occurrences_source ON calendar_occurrences(source_id);

-- `events` уже занята событиями запусков агентов (001) — мои события в cal_events.
CREATE TABLE cal_events (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  start_date  TEXT NOT NULL,                                       -- местные, USER_TZ
  start_time  TEXT,                                                -- NULL — весь день
  end_date    TEXT NOT NULL,                                       -- включительно
  end_time    TEXT,
  repeat      TEXT,                                                -- RRULE-подмножество 5.2, DAILY и реже
  exdates     TEXT NOT NULL DEFAULT '[]',                          -- JSON: удалённые вхождения (даты начала)
  location    TEXT NOT NULL DEFAULT '',
  notes       TEXT NOT NULL DEFAULT '',
  created_by  TEXT NOT NULL,                                       -- me | id агента
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX cal_events_start ON cal_events(start_date);

-- «Скрыть это событие» у подписки — локально, по UID.
CREATE TABLE calendar_hidden (
  source_id TEXT NOT NULL REFERENCES calendar_sources(id) ON DELETE CASCADE,
  uid       TEXT NOT NULL,
  PRIMARY KEY (source_id, uid)
);

-- Напоминания событий: моё событие (id) или вхождение подписки (occ:<source>:<uid>:<start_at>).
ALTER TABLE reminders ADD COLUMN event_id TEXT;
CREATE UNIQUE INDEX reminders_event ON reminders(event_id, offset_min) WHERE event_id IS NOT NULL;
