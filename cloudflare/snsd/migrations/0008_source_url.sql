ALTER TABLE works ADD COLUMN source_url TEXT;

CREATE INDEX IF NOT EXISTS idx_works_source_url
  ON works(source_url)
  WHERE source_url IS NOT NULL;
