-- Durable snapshot of the Dailymotion Short Series list.
-- Dailymotion's search API is flaky; keeping the last good payload in the
-- database lets cold serverless instances serve content instead of an
-- empty page while the upstream recovers.
CREATE TABLE IF NOT EXISTS short_series_snapshot (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  payload JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
