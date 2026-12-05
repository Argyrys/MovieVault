-- Playback / SEO health monitoring.
-- One row per title, written by the monitor sweep (routes/monitor.js),
-- read by the sitemap (drops excluded titles) and the admin panel.

CREATE TABLE IF NOT EXISTS title_health (
  media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'tv')),
  tmdb_id INTEGER NOT NULL,

  -- Layer 1: /api/title/:type/:id resolves to real metadata.
  page_ok BOOLEAN,
  page_detail TEXT,
  -- Consecutive confirmed 404s; >= 3 pulls the title out of the sitemap.
  page_streak INTEGER NOT NULL DEFAULT 0,

  -- Layer 2: /api/stream/:type/:id returns at least one server.
  streams_ok BOOLEAN,
  stream_detail TEXT,
  -- Consecutive NO_SERVERS results; >= 3 flags the title as broken.
  stream_streak INTEGER NOT NULL DEFAULT 0,

  -- Layer 3: direct streams actually answer (HLS manifest / media probe).
  playback_ok BOOLEAN,
  playback_detail TEXT,

  excluded BOOLEAN NOT NULL DEFAULT FALSE,
  broken BOOLEAN NOT NULL DEFAULT FALSE,

  last_checked_at TIMESTAMPTZ,
  last_deep_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (media_type, tmdb_id)
);

CREATE INDEX IF NOT EXISTS idx_title_health_excluded ON title_health (excluded) WHERE excluded;
CREATE INDEX IF NOT EXISTS idx_title_health_broken ON title_health (broken) WHERE broken;
CREATE INDEX IF NOT EXISTS idx_title_health_checked ON title_health (last_checked_at);

-- Cursor, sweep counters and the run lock for the batch sweeper.
CREATE TABLE IF NOT EXISTS monitor_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Per-provider probe outcomes collected during deep (playback) checks.
CREATE TABLE IF NOT EXISTS provider_health (
  provider_id TEXT PRIMARY KEY,
  checks INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  last_ok_at TIMESTAMPTZ,
  last_failure_at TIMESTAMPTZ,
  last_failure_detail TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
