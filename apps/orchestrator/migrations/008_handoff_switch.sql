-- Handoff и переключение движка по лимиту (шаг 3.4): worktree и ветка принадлежат задаче.
ALTER TABLE tasks ADD COLUMN branch TEXT;              -- kityz/<id>-<slug>; NULL — задача без репо или ещё не запускалась
ALTER TABLE tasks ADD COLUMN current_engine TEXT;      -- «липкий» движок начатой задачи
ALTER TABLE tasks ADD COLUMN engine_switches INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN continue_from_job TEXT;   -- ждёт продолжения после этого запуска (limit)
ALTER TABLE tasks ADD COLUMN blocked_reason TEXT;      -- почему не идёт: ждёт сброса лимита, машина офлайн, checkpoint не прошёл

ALTER TABLE jobs ADD COLUMN kind TEXT NOT NULL DEFAULT 'run';   -- run | continuation
ALTER TABLE jobs ADD COLUMN prev_job_id TEXT;
ALTER TABLE jobs ADD COLUMN facts TEXT;                -- факты раннера в момент остановки (markdown)
ALTER TABLE jobs ADD COLUMN checkpoint TEXT;           -- JSON {ok, sha?, error?}
ALTER TABLE jobs ADD COLUMN reset_at TEXT;             -- при limit: когда движок снова доступен

ALTER TABLE handoffs ADD COLUMN engine TEXT;
