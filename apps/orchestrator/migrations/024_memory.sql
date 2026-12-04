-- Долгосрочная память (6.4). Правда — AI/Agents/<id>/memory.md и AI/Agents/team/memory.md, здесь — индекс и служебное:
-- типы, важность, срок, доверие, статус, закрепление, использование. Старая FTS-таблица memories переносится и удаляется.
CREATE TABLE memory_items (
  id           TEXT PRIMARY KEY,              -- m-xxxxxx, он же якорь ^m-xxxxxx в memory.md
  scope        TEXT NOT NULL,                 -- id агента | team
  type         TEXT NOT NULL,                 -- preference | decision | fact | episode
  text         TEXT NOT NULL,                 -- '' после Forget (остаётся хеш в memory_tombstones)
  about        TEXT NOT NULL DEFAULT 'me',    -- me | system | project:<name> | person:<имя>
  importance   INTEGER NOT NULL DEFAULT 2,
  expires_at   TEXT,
  source       TEXT NOT NULL,                 -- agent | me | consolidation
  source_job   TEXT,
  source_task  TEXT,
  trust        TEXT NOT NULL,                 -- direct | derived | external
  status       TEXT NOT NULL,                 -- active | pending | superseded | forgotten
  supersedes   TEXT,
  pinned       INTEGER NOT NULL DEFAULT 0,
  edited_by_me INTEGER NOT NULL DEFAULT 0,
  in_vault     INTEGER NOT NULL DEFAULT 0,
  noticed      INTEGER NOT NULL DEFAULT 1,    -- 0 — новая preference / decision, карточка в Inbox
  tags         TEXT NOT NULL DEFAULT '',
  hash         TEXT NOT NULL DEFAULT '',      -- sha256 нормализованного текста (дубли, Forget); '' — досчитает оркестратор
  vault_hash   TEXT NOT NULL DEFAULT '',      -- хеш текста, каким он был в memory.md при последней синхронизации: кто правил — я в файле или система
  created_at   TEXT NOT NULL,
  last_used_at TEXT,
  use_count    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX memory_items_scope ON memory_items(scope, status);

-- два индекса: слова (префиксы, без диакритики) и триграммы (морфология ru/de, «pnpm-проект»)
CREATE VIRTUAL TABLE memory_fts USING fts5(text, tags, content='memory_items', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2');
CREATE VIRTUAL TABLE memory_fts_tri USING fts5(text, content='memory_items', content_rowid='rowid', tokenize='trigram');
CREATE TRIGGER memory_items_ai AFTER INSERT ON memory_items BEGIN
  INSERT INTO memory_fts(rowid, text, tags) VALUES (new.rowid, new.text, new.tags);
  INSERT INTO memory_fts_tri(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER memory_items_ad AFTER DELETE ON memory_items BEGIN
  INSERT INTO memory_fts(memory_fts, rowid, text, tags) VALUES ('delete', old.rowid, old.text, old.tags);
  INSERT INTO memory_fts_tri(memory_fts_tri, rowid, text) VALUES ('delete', old.rowid, old.text);
END;
CREATE TRIGGER memory_items_au AFTER UPDATE OF text, tags ON memory_items BEGIN
  INSERT INTO memory_fts(memory_fts, rowid, text, tags) VALUES ('delete', old.rowid, old.text, old.tags);
  INSERT INTO memory_fts_tri(memory_fts_tri, rowid, text) VALUES ('delete', old.rowid, old.text);
  INSERT INTO memory_fts(rowid, text, tags) VALUES (new.rowid, new.text, new.tags);
  INSERT INTO memory_fts_tri(rowid, text) VALUES (new.rowid, new.text);
END;

-- Forget: повторная запись того же текста тем же scope — отказ 90 дней
CREATE TABLE memory_tombstones (
  hash         TEXT NOT NULL,
  scope        TEXT NOT NULL,
  forgotten_at TEXT NOT NULL,
  PRIMARY KEY (hash, scope)
);
-- какая запись попала в какой запуск (экран Memory, дашборд 6.5)
CREATE TABLE memory_uses (
  memory_id TEXT NOT NULL,
  job_id    TEXT,
  at        TEXT NOT NULL
);
CREATE INDEX memory_uses_memory ON memory_uses(memory_id);
-- недельная консолидация: что применено само, что ждёт меня (Memory review)
CREATE TABLE memory_reviews (
  id         TEXT PRIMARY KEY,
  scope      TEXT NOT NULL,
  created_at TEXT NOT NULL,
  changes    TEXT NOT NULL,                   -- JSON: [{kind, ids, text, type, reason, question, status}]
  applied    TEXT NOT NULL DEFAULT '{}',      -- JSON: что применено без меня {expired, merged}
  status     TEXT NOT NULL DEFAULT 'pending'  -- pending | done
);

-- перенос: fact, важность 2, derived, без потерь (хеш досчитает оркестратор при старте)
INSERT INTO memory_items (id, scope, type, text, about, importance, source, source_job, trust, status, tags, created_at)
  SELECT 'm-' || lower(substr(hex(randomblob(3)), 1, 6)), agent, 'fact', note, 'me', 2, 'agent', nullif(job_id, ''), 'derived', 'active', tags, created_at FROM memories;
DROP TABLE memories;
