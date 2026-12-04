-- Действие класса A, которое после одобрения выполняет система (шаг 3.3): 'push_branch' или NULL.
ALTER TABLE approvals ADD COLUMN execute TEXT;
