-- 0003_remote_hosts.sql
-- Pairing tokens are one-use and expire; a paired host keeps only the hash of
-- its long-lived token, so a database copy is not a set of live credentials.

CREATE TABLE pairing_tokens (
  token_hash TEXT PRIMARY KEY,
  name       TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  created_by TEXT
);

ALTER TABLE hosts ADD COLUMN host_token_hash TEXT;
CREATE UNIQUE INDEX idx_hosts_host_token_hash ON hosts (host_token_hash);
