-- Bob (шаг 5.7): учёт трат в целых центах, категории с недельными лимитами, правила «магазин → категория».
-- Конкретные суммы и лимиты — только здесь, в БД (не в репо и не в тестах).
CREATE TABLE money_categories (
  id                  TEXT PRIMARY KEY,
  label               TEXT NOT NULL,
  space               TEXT NOT NULL,              -- weekly | bills | gifts | buffer | income | savings
  weekly_limit_cents  INTEGER,                    -- null — без недельного лимита
  monthly_cap_cents   INTEGER,
  keywords_json       TEXT NOT NULL DEFAULT '[]',
  sort                INTEGER NOT NULL DEFAULT 0
);
INSERT INTO money_categories (id, label, space, keywords_json, sort) VALUES
  ('groceries', 'Groceries', 'weekly', '["rewe","lidl","aldi","edeka","penny","netto","kaufland","budni","rossmann","dm","продукты","groceries","lebensmittel"]', 1),
  ('restaurants_coffee', 'Restaurants & coffee', 'weekly', '["coffee","kaffee","кофе","cafe","restaurant","обед","ужин","döner","doner","pizza","bar","bäcker","backer","mcdonalds","starbucks"]', 2),
  ('transport_extra', 'Transport extra', 'weekly', '["miles","bolt","uber","taxi","такси","freenow","share","tier","lime"]', 3),
  ('misc_small', 'Health, household & small', 'weekly', '["apotheke","pharmacy","kino","cinema","amazon","ikea","tedi","action"]', 4),
  ('bills', 'Bills', 'bills', '["miete","rent","netflix","spotify","vodafone","telekom","o2","strom","versicherung","hvv","deutschlandticket"]', 5),
  ('gifts_transfers', 'Gifts & transfers', 'gifts', '["geschenk","gift","подарок"]', 6),
  ('income', 'Income', 'income', '["gehalt","salary","lohn"]', 7),
  ('savings', 'Savings & own spaces', 'savings', '[]', 8),
  ('other', 'Other', 'weekly', '[]', 9);

CREATE TABLE merchant_rules (
  merchant      TEXT PRIMARY KEY,                 -- normalizeMerchant()
  category      TEXT NOT NULL,
  tag           TEXT,
  learned_from  TEXT NOT NULL,                    -- me | bob
  updated_at    TEXT NOT NULL
);

CREATE TABLE money_entries (
  id                TEXT PRIMARY KEY,
  date              TEXT NOT NULL,                -- местная дата
  amount_cents      INTEGER NOT NULL,             -- > 0 трата, < 0 возврат
  currency          TEXT NOT NULL DEFAULT 'EUR',
  amount_eur_cents  INTEGER NOT NULL,
  fx                INTEGER NOT NULL DEFAULT 0,
  direction         TEXT NOT NULL DEFAULT 'out',  -- out | in
  merchant          TEXT NOT NULL DEFAULT '',
  category          TEXT NOT NULL,
  tag               TEXT,
  space             TEXT NOT NULL,
  payment           TEXT NOT NULL DEFAULT 'unknown',
  source            TEXT NOT NULL,                -- receipt | invoice | csv | manual | bob
  document_id       TEXT,
  csv_row_hash      TEXT,
  import_id         TEXT,
  note              TEXT,
  flags             TEXT NOT NULL DEFAULT '',
  status            TEXT NOT NULL,                -- draft | accepted | rejected
  created_by        TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  decided_at        TEXT,
  linked_entry_id   TEXT
);
CREATE INDEX money_entries_date ON money_entries(status, date);
CREATE UNIQUE INDEX money_entries_csv ON money_entries(csv_row_hash) WHERE csv_row_hash IS NOT NULL AND status != 'rejected';
