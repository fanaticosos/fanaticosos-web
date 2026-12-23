-- An article the owner is done with can be put out of sight without being
-- destroyed. Every foreign key in this schema is ON DELETE RESTRICT on
-- purpose: what was published keeps its history. So the publisher archives
-- instead of deleting, and the list simply stops showing it.
ALTER TABLE articles ADD COLUMN archived_at TEXT;
