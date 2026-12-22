-- 0001_init.sql
-- Identity, hosts and metric history. Everything else is added by later
-- migrations. Safe to run twice: the runner only applies a file once.

CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('admin','operator','viewer')),
  totp_secret   TEXT,
  totp_enabled  INTEGER NOT NULL DEFAULT 0,
  disabled      INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  last_login_at INTEGER
);

CREATE TABLE sessions (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  ip         TEXT,
  user_agent TEXT
);

CREATE TABLE hosts (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('local','agent')),
  status      TEXT NOT NULL DEFAULT 'unknown'
                            CHECK (status IN ('online','offline','degraded','unknown')),
  pairing_token_hash TEXT,
  agent_public_key   TEXT,
  protocol_version   TEXT,
  os_name     TEXT, os_version TEXT, kernel TEXT, arch TEXT,
  cpu_model   TEXT, cpu_cores INTEGER, mem_total INTEGER,
  docker_version TEXT, compose_version TEXT,
  labels      TEXT NOT NULL DEFAULT '{}',
  maintenance INTEGER NOT NULL DEFAULT 0,
  last_seen_at INTEGER,
  created_at  INTEGER NOT NULL
);

CREATE TABLE metric_samples (
  host_id    TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  ts         INTEGER NOT NULL,
  cpu_pct    REAL,
  load1      REAL, load5 REAL, load15 REAL,
  mem_used   INTEGER, mem_total INTEGER,
  swap_used  INTEGER, swap_total INTEGER,
  net_rx_bps INTEGER, net_tx_bps INTEGER,
  uptime_s   INTEGER,
  temp_c     REAL,
  disk_json  TEXT,
  PRIMARY KEY (host_id, ts)
);
CREATE INDEX idx_samples_host_ts ON metric_samples (host_id, ts);

CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
