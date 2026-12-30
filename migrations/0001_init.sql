-- Cross-session memory: one row per unique failure fingerprint.
CREATE TABLE IF NOT EXISTS failures (
  fingerprint   TEXT PRIMARY KEY,           -- stable hash of normalized error lines
  category      TEXT NOT NULL,
  root_cause    TEXT NOT NULL,
  fix_summary   TEXT NOT NULL,
  seen_count    INTEGER NOT NULL DEFAULT 1,
  first_seen    TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_failures_category ON failures(category, last_seen DESC);

-- One row per triage run; the workflow updates status and stores the final result.
CREATE TABLE IF NOT EXISTS runs (
  run_id        TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL,
  status        TEXT NOT NULL,              -- running | complete | error
  result_json   TEXT,
  error         TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Observability: per-step timeline the UI streams (duration, tokens, detail).
CREATE TABLE IF NOT EXISTS run_events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id        TEXT NOT NULL,
  step          TEXT NOT NULL,
  status        TEXT NOT NULL,              -- started | done | error
  duration_ms   INTEGER,
  tokens        INTEGER,
  detail        TEXT,
  ts            TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_run_events_run ON run_events(run_id, id);
