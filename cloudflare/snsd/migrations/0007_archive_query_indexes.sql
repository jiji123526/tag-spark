CREATE INDEX IF NOT EXISTS idx_works_collection_series_order
  ON works(collection, series_id, series_order);
