-- The source marks restaurants open or closed with a flag and also lists opening hours.
-- The flag decides whether orders are taken; hours are enforced only when ingestion says so.
ALTER TABLE restaurants ADD COLUMN listed_hours text;
ALTER TABLE restaurants ADD COLUMN enforce_hours boolean NOT NULL DEFAULT false;

-- One row per ingestion, with the full report, so the origin of the live catalogue is on record.
CREATE TABLE ingestion_runs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  finished_at timestamptz NOT NULL DEFAULT now(),
  source_sha256 text NOT NULL,
  report jsonb NOT NULL
);
