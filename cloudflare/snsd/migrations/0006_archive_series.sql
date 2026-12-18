CREATE TABLE IF NOT EXISTS archive_series (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

ALTER TABLE works ADD COLUMN collection TEXT NOT NULL DEFAULT 'snsd';
ALTER TABLE works ADD COLUMN group_name TEXT;
ALTER TABLE works ADD COLUMN series_id INTEGER REFERENCES archive_series(id) ON DELETE SET NULL;
ALTER TABLE works ADD COLUMN series_order INTEGER;

CREATE INDEX IF NOT EXISTS idx_works_collection_created_at
  ON works(collection, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_works_series_order
  ON works(series_id, series_order);
CREATE UNIQUE INDEX IF NOT EXISTS idx_archive_series_order
  ON works(series_id, series_order)
  WHERE series_id IS NOT NULL;
