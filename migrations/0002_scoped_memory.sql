-- Scope failure memory so private repo failures stay private.
-- 'public' = chat UI (shared demo memory); 'gh:<repository id>' = GitHub App runs.
CREATE TABLE failures_scoped (
  scope         TEXT NOT NULL DEFAULT 'public',
  fingerprint   TEXT NOT NULL,
  category      TEXT NOT NULL,
  root_cause    TEXT NOT NULL,
  fix_summary   TEXT NOT NULL,
  seen_count    INTEGER NOT NULL DEFAULT 1,
  first_seen    TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen     TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (scope, fingerprint)
);
INSERT INTO failures_scoped (fingerprint, category, root_cause, fix_summary, seen_count, first_seen, last_seen)
  SELECT fingerprint, category, root_cause, fix_summary, seen_count, first_seen, last_seen FROM failures;
DROP TABLE failures;
ALTER TABLE failures_scoped RENAME TO failures;
CREATE INDEX idx_failures_category ON failures(scope, category, last_seen DESC);
