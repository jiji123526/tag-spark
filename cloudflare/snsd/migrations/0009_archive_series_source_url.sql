ALTER TABLE archive_series ADD COLUMN source_url TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_archive_series_source_url
  ON archive_series(source_url)
  WHERE source_url IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_works_source_url_unique
  ON works(source_url)
  WHERE source_url IS NOT NULL;
