-- Вложения (шаг 4.6): блобы контент-адресно в data/attachments/<sha256>, черновик до Send, доставка раннером по id.
-- Дубликаты не копируются: ссылки на блоб — строки с тем же sha256.
CREATE TABLE attachments (
  id             TEXT PRIMARY KEY,
  sha256         TEXT NOT NULL,              -- после удаления метаданных
  git_blob       TEXT NOT NULL,              -- sha1 git-блоба: guard импорта ловит точную копию в коммите
  size           INTEGER NOT NULL,
  mime           TEXT NOT NULL,
  name           TEXT NOT NULL,              -- безопасное имя (sanitizeFilename), уникально в задаче
  orig_name      TEXT NOT NULL,              -- только для показа
  agent_id       TEXT NOT NULL,
  task_id        TEXT REFERENCES tasks(id),  -- NULL, пока черновик
  status         TEXT NOT NULL,              -- draft | ready | delivered | rejected | expired
  meta_stripped  INTEGER NOT NULL DEFAULT 0,
  commit_allowed INTEGER NOT NULL DEFAULT 0, -- одобрение commit_attachment
  created_at     TEXT NOT NULL,
  delivered_at   TEXT
);
CREATE INDEX attachments_task ON attachments(task_id);
CREATE INDEX attachments_sha ON attachments(sha256);
CREATE INDEX attachments_status ON attachments(status, created_at);

-- Бинарные файлы, добавленные веткой (импорт): карточка push показывает их до пуша.
ALTER TABLE jobs ADD COLUMN binaries TEXT;
