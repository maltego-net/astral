-- Learn: cards come from Learning/<Deck>/Cards.md in the vault; here only the schedule (FSRS) and the review log.
CREATE TABLE learn_cards (
  id TEXT PRIMARY KEY,          -- ^c-xxxxxx from the file (reverse side: ^c-xxxxxx-r)
  deck TEXT NOT NULL,
  path TEXT NOT NULL,
  kind TEXT NOT NULL,           -- basic | cloze
  front TEXT NOT NULL,
  back TEXT NOT NULL,
  state_json TEXT,              -- FSRS card; NULL = not introduced yet
  due TEXT,                     -- ISO, copy of state.due for the query
  introduced_at TEXT,
  suspended INTEGER NOT NULL DEFAULT 0, -- the line is gone from the file
  bad INTEGER NOT NULL DEFAULT 0        -- reported as bad in a session; Tutor fixes it
);
CREATE INDEX learn_cards_due ON learn_cards (due);
CREATE TABLE learn_reviews (
  card_id TEXT NOT NULL,
  at TEXT NOT NULL,
  rating INTEGER NOT NULL,      -- 1 again, 2 hard, 3 good, 4 easy
  ms INTEGER
);
CREATE INDEX learn_reviews_card ON learn_reviews (card_id, at);
