-- 0006_ops.sql
-- Monitors, alert rules, notification channels and image update checks.
-- Everything here is an index or a record: monitors can be recreated, and the
-- audit log stays the durable account of what was sent.

CREATE TABLE monitors (
  id                    TEXT PRIMARY KEY,
  host_id               TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  name                  TEXT NOT NULL,
  kind                  TEXT NOT NULL CHECK (kind IN ('http','tcp','ping','docker')),
  target                TEXT NOT NULL,
  interval_s            INTEGER NOT NULL DEFAULT 60,
  retries               INTEGER NOT NULL DEFAULT 2,
  timeout_ms            INTEGER NOT NULL DEFAULT 5000,
  enabled               INTEGER NOT NULL DEFAULT 1,
  status                TEXT NOT NULL DEFAULT 'unknown' CHECK (status IN ('up','down','unknown')),
  consecutive_failures  INTEGER NOT NULL DEFAULT 0,
  consecutive_successes INTEGER NOT NULL DEFAULT 0,
  latency_ms            INTEGER,
  last_checked_at       INTEGER,
  last_error            TEXT,
  created_at            INTEGER NOT NULL
);
CREATE INDEX idx_monitors_host ON monitors (host_id);

CREATE TABLE monitor_events (
  id         TEXT PRIMARY KEY,
  monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
  ts         INTEGER NOT NULL,
  status     TEXT NOT NULL,
  latency_ms INTEGER,
  message    TEXT
);
CREATE INDEX idx_monitor_events ON monitor_events (monitor_id, ts);

CREATE TABLE alert_rules (
  id         TEXT PRIMARY KEY,
  metric     TEXT NOT NULL,
  comparison TEXT NOT NULL DEFAULT 'gt' CHECK (comparison IN ('gt','lt')),
  threshold  REAL NOT NULL,
  for_s      INTEGER NOT NULL DEFAULT 300,
  level      TEXT NOT NULL DEFAULT 'warning' CHECK (level IN ('info','warning','critical')),
  enabled    INTEGER NOT NULL DEFAULT 1,
  builtin    INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

-- One row per rule and host, kept across restarts so a restart does not
-- notify again for a condition that was already reported.
CREATE TABLE alert_state (
  rule_id          TEXT NOT NULL,
  host_id          TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('ok','pending','firing')),
  since            INTEGER NOT NULL,
  last_value       REAL,
  last_notified_at INTEGER,
  PRIMARY KEY (rule_id, host_id)
);

CREATE TABLE notifications (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('ntfy','discord','slack','smtp','webhook','apprise')),
  config     TEXT NOT NULL,
  enabled    INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

CREATE TABLE image_checks (
  stack_id         TEXT NOT NULL,
  service          TEXT NOT NULL,
  image            TEXT NOT NULL,
  local_digest     TEXT,
  remote_digest    TEXT,
  update_available INTEGER NOT NULL DEFAULT 0,
  pinned           INTEGER NOT NULL DEFAULT 0,
  note             TEXT,
  checked_at       INTEGER NOT NULL,
  PRIMARY KEY (stack_id, service)
);

CREATE TABLE image_rollbacks (
  id                TEXT PRIMARY KEY,
  stack_id          TEXT NOT NULL,
  service           TEXT NOT NULL,
  image             TEXT NOT NULL,
  previous_image_id TEXT NOT NULL,
  created_at        INTEGER NOT NULL,
  expires_at        INTEGER NOT NULL
);
