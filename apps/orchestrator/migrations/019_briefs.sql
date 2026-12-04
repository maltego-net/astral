-- Утренний бриф и недельный обзор (шаг 5.5): один на (дата, вид) — повторная генерация заменяет.
CREATE TABLE briefs (
  date            TEXT NOT NULL,                    -- местная дата (weekly — воскресенье недели)
  kind            TEXT NOT NULL,                    -- morning | weekly
  data_json       TEXT NOT NULL,                    -- BriefData (zod)
  intro           TEXT NOT NULL,
  intro_source    TEXT NOT NULL,                    -- model | template
  text_md         TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  pushed_at       TEXT,
  journal_status  TEXT,                             -- written | skipped:<причина>
  PRIMARY KEY (date, kind)
);
