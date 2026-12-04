-- Money v2: starter categories the bank statements need (rent, shopping, education, leisure). Rent leaves Bills.
INSERT OR IGNORE INTO money_categories (id, label, space, keywords_json, sort) VALUES
  ('rent', 'Rent', 'bills', '["miete","rent","wohnung","nebenkosten"]', 10),
  ('shopping', 'Shopping & clothes', 'weekly', '["zara","mango","h&m","primark","uniqlo","zalando","about you"]', 11),
  ('education', 'Education', 'bills', '["course","kurs","schule","university","universität","council"]', 12),
  ('leisure', 'Leisure & subscriptions', 'weekly', '["steam","playstation","netflix","kino","museum","theater"]', 13);
UPDATE money_categories SET keywords_json = (SELECT json_group_array(value) FROM json_each(keywords_json) WHERE value NOT IN ('miete', 'rent')) WHERE id = 'bills';
UPDATE money_categories SET sort = 99 WHERE id = 'other';
