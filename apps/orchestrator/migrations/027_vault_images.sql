-- Картинки из vault_read (блок image): свой бюджет байтов на запуск, отдельно от 2 МБ текста.
ALTER TABLE vault_counters ADD COLUMN image_bytes INTEGER NOT NULL DEFAULT 0;
