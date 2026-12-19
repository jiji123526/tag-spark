ALTER TABLE archive_series ADD COLUMN author TEXT NOT NULL DEFAULT '';
ALTER TABLE archive_series ADD COLUMN group_name TEXT NOT NULL DEFAULT '';
ALTER TABLE archive_series ADD COLUMN pairing TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_archive_series_identity
  ON archive_series(title, author, group_name, pairing);

UPDATE archive_series
SET author = COALESCE((
      SELECT w.author
      FROM works w
      WHERE w.series_id = archive_series.id
      ORDER BY CASE WHEN w.series_order IS NULL THEN 1 ELSE 0 END, w.series_order, w.created_at, w.id
      LIMIT 1
    ), ''),
    group_name = COALESCE((
      SELECT w.group_name
      FROM works w
      WHERE w.series_id = archive_series.id
      ORDER BY CASE WHEN w.series_order IS NULL THEN 1 ELSE 0 END, w.series_order, w.created_at, w.id
      LIMIT 1
    ), ''),
    pairing = COALESCE((
      SELECT w.pairing
      FROM works w
      WHERE w.series_id = archive_series.id
      ORDER BY CASE WHEN w.series_order IS NULL THEN 1 ELSE 0 END, w.series_order, w.created_at, w.id
      LIMIT 1
    ), '');

INSERT INTO archive_series (title, description, created_by, author, group_name, pairing)
SELECT w.title, '', MIN(w.created_by), w.author, COALESCE(w.group_name, ''), w.pairing
FROM works w
WHERE w.collection = 'archive' AND w.series_id IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM archive_series s
    WHERE s.title = w.title
      AND s.author = w.author
      AND s.group_name = COALESCE(w.group_name, '')
      AND s.pairing = w.pairing
  )
GROUP BY w.title, w.author, COALESCE(w.group_name, ''), w.pairing;

WITH ranked AS MATERIALIZED (
  SELECT w.id AS work_id,
    (SELECT MIN(s.id)
      FROM archive_series s
      WHERE s.title = w.title
        AND s.author = w.author
        AND s.group_name = COALESCE(w.group_name, '')
        AND s.pairing = w.pairing) AS series_id,
    COALESCE((
      SELECT MAX(existing.series_order)
      FROM works existing
      WHERE existing.series_id = (
        SELECT MIN(s.id)
        FROM archive_series s
        WHERE s.title = w.title
          AND s.author = w.author
          AND s.group_name = COALESCE(w.group_name, '')
          AND s.pairing = w.pairing
      )
    ), 0) + ROW_NUMBER() OVER (
      PARTITION BY w.title, w.author, COALESCE(w.group_name, ''), w.pairing
      ORDER BY w.created_at, w.id
    ) AS series_order
  FROM works w
  WHERE w.collection = 'archive' AND w.series_id IS NULL
)
UPDATE works
SET series_id = (SELECT ranked.series_id FROM ranked WHERE ranked.work_id = works.id),
    series_order = (SELECT ranked.series_order FROM ranked WHERE ranked.work_id = works.id)
WHERE id IN (SELECT ranked.work_id FROM ranked);
