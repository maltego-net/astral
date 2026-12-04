-- Эпики и находки (шаг 3.6). Только добавляет: старые задачи становятся kind='task', auto_run=0.
ALTER TABLE tasks ADD COLUMN kind TEXT NOT NULL DEFAULT 'task';      -- task | epic | review | finding
ALTER TABLE tasks ADD COLUMN auto_run INTEGER NOT NULL DEFAULT 0;    -- ставит только одобрение плана
CREATE INDEX tasks_parent ON tasks(parent_id);
CREATE INDEX tasks_auto_run ON tasks(auto_run, status);

-- Задача стартует, когда все depends_on готовы.
CREATE TABLE task_deps (
  task_id    TEXT NOT NULL REFERENCES tasks(id),
  depends_on TEXT NOT NULL REFERENCES tasks(id),
  PRIMARY KEY (task_id, depends_on)
);

-- События эпика, которые будят Felix (подзадача blocked / failed); копятся до запуска координации.
CREATE TABLE epic_events (
  id         INTEGER PRIMARY KEY,
  epic_id    TEXT NOT NULL REFERENCES tasks(id),
  text       TEXT NOT NULL,
  job_id     TEXT,                    -- запуск координации, который их разобрал; NULL — ждут
  created_at TEXT NOT NULL
);
CREATE INDEX epic_events_epic ON epic_events(epic_id, job_id);

-- Отчёт аудита (submit_findings) целиком: находки JSON-массивом, у high / critical — id созданной задачи.
CREATE TABLE findings_reports (
  id         TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL REFERENCES tasks(id),
  job_id     TEXT NOT NULL,
  agent      TEXT NOT NULL,
  summary    TEXT NOT NULL,
  findings   TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX findings_task ON findings_reports(task_id);
