-- Vault (шаг 5.1): поиск по заметкам, предложения правок агентов через одобрение, аудит, счётчики запуска, журнал git-синхронизации.

-- Полнотекстовый индекс: обновляет watcher. zone — для фильтра агентских запросов в SQL (agent_home — agent_home:<id>).
CREATE VIRTUAL TABLE vault_fts USING fts5(path UNINDEXED, title, body, zone UNINDEXED, tokenize = 'unicode61 remove_diacritics 2');

CREATE TABLE vault_proposals (
  id          TEXT PRIMARY KEY,
  agent_id    TEXT NOT NULL,
  job_id      TEXT,
  path        TEXT NOT NULL,
  base_hash   TEXT,                                       -- NULL — новый файл
  content     TEXT NOT NULL,
  reason      TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending',            -- pending | applied | rejected | stale
  approval_id TEXT,
  comment     TEXT,
  created_at  TEXT NOT NULL,
  decided_at  TEXT
);
CREATE INDEX vault_proposals_status ON vault_proposals(status, created_at);
CREATE INDEX vault_proposals_approval ON vault_proposals(approval_id);

-- Кто что делал с vault (чтения агентов тоже); хранится RETENTION_DAYS.
CREATE TABLE vault_audit (
  id          INTEGER PRIMARY KEY,
  at          TEXT NOT NULL,
  who         TEXT NOT NULL,                              -- me | id агента | system | git
  op          TEXT NOT NULL,
  path        TEXT NOT NULL,
  zone        TEXT,
  hash_before TEXT,
  hash_after  TEXT,
  job_id      TEXT
);
CREATE INDEX vault_audit_at ON vault_audit(at);
CREATE INDEX vault_audit_who ON vault_audit(who, at);

-- Лимиты запуска: чтения/поиск ≤ 200 и ≤ 2 МБ, записи и предложения ≤ 20. В БД — переживают перезапуск.
CREATE TABLE vault_counters (
  job_id     TEXT PRIMARY KEY,
  reads      INTEGER NOT NULL DEFAULT 0,
  read_bytes INTEGER NOT NULL DEFAULT 0,
  writes     INTEGER NOT NULL DEFAULT 0
);

-- Git-синхронизация (сервер): конфликты и ошибки для System → Vault.
CREATE TABLE vault_sync_log (
  id   INTEGER PRIMARY KEY,
  at   TEXT NOT NULL,
  kind TEXT NOT NULL,                                     -- ok | conflict | error
  text TEXT NOT NULL
);
