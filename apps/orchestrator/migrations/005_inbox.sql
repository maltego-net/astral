-- Сообщения агент → агент (шаг 3.2): лежат в треде team с получателем, пока он их не прочитает.
ALTER TABLE messages ADD COLUMN recipient TEXT;   -- id агента-получателя; NULL — не личное сообщение
ALTER TABLE messages ADD COLUMN read_at TEXT;
CREATE INDEX messages_inbox ON messages(recipient, read_at);
