-- Money v2: which account an entry belongs to (n26 | wise | mono | tr | cash). The list itself lives in code.
ALTER TABLE money_entries ADD COLUMN account TEXT;
UPDATE money_entries SET account = 'n26' WHERE source = 'csv';
