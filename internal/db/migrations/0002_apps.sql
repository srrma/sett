-- 0002_apps.sql
-- Stacks and apps are an index over the Docker daemon, plus the audit trail for
-- every action taken through Hearth. The DB can be rebuilt from `docker ps -a`.

CREATE TABLE stacks (
  id           TEXT PRIMARY KEY,
  host_id      TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  path         TEXT NOT NULL,
  compose_file TEXT NOT NULL DEFAULT 'compose.yaml',
  env_file     TEXT,
  source       TEXT NOT NULL DEFAULT 'hearth'
                        CHECK (source IN ('hearth','imported','template')),
  managed      INTEGER NOT NULL DEFAULT 1,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  UNIQUE (host_id, name)
);

CREATE TABLE apps (
  id           TEXT PRIMARY KEY,
  host_id      TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  stack_id     TEXT REFERENCES stacks(id) ON DELETE SET NULL,
  name         TEXT NOT NULL,
  display_name TEXT,
  image        TEXT NOT NULL,
  image_digest TEXT,
  state        TEXT NOT NULL,
  health       TEXT,
  exit_code    INTEGER,
  ports_json   TEXT,
  labels_json  TEXT,
  limits_json  TEXT,
  created_at   INTEGER,
  started_at   INTEGER,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX idx_apps_host ON apps (host_id);
CREATE INDEX idx_apps_stack ON apps (stack_id);

CREATE TABLE audit_log (
  id      TEXT PRIMARY KEY,
  ts      INTEGER NOT NULL,
  user_id TEXT,
  host_id TEXT,
  action  TEXT NOT NULL,
  target  TEXT,
  detail  TEXT,
  ip      TEXT
);
CREATE INDEX idx_audit_ts ON audit_log (ts);
