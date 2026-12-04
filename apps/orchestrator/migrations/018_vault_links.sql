-- Заметки (шаг 5.4): индекс ссылок и имён заметок поверх 5.1 — backlinks, автодополнение [[, разрешение имён, Recent.
-- Обновляются вместе с FTS (запись через VaultStore и watcher).

CREATE TABLE vault_notes (
  path    TEXT PRIMARY KEY,
  name    TEXT NOT NULL,                 -- имя файла без .md, в нижнем регистре
  aliases TEXT NOT NULL DEFAULT '[]',    -- JSON: aliases из frontmatter (как в файле)
  mtime   TEXT
);
CREATE INDEX vault_notes_name ON vault_notes(name);
CREATE INDEX vault_notes_mtime ON vault_notes(mtime);

CREATE TABLE vault_links (
  id      INTEGER PRIMARY KEY,
  "from"  TEXT NOT NULL,                 -- путь заметки со ссылкой
  to_name TEXT NOT NULL,                 -- как в ссылке: «Note» или «Folder/Note», без #/^/|
  heading TEXT,
  block   TEXT,
  embed   INTEGER NOT NULL DEFAULT 0,
  line    INTEGER NOT NULL,              -- с 1
  context TEXT NOT NULL DEFAULT ''       -- строка со ссылкой (≤ 200 символов) для Backlinks
);
CREATE INDEX vault_links_from ON vault_links("from");
CREATE INDEX vault_links_to ON vault_links(to_name COLLATE NOCASE);
