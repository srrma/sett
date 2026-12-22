-- 0004_games.sql
-- Game servers: a stack plus one row here plus a template. The data folder is
-- the only path the file manager, backups and the settings editor may reach.

CREATE TABLE games (
  id             TEXT PRIMARY KEY,
  host_id        TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  stack_id       TEXT NOT NULL REFERENCES stacks(id) ON DELETE CASCADE,
  app_id         TEXT,
  template_id    TEXT NOT NULL,
  display_name   TEXT NOT NULL,
  console_mode   TEXT NOT NULL CHECK (console_mode IN ('stdin','rcon','rest','log')),
  rcon_transport TEXT CHECK (rcon_transport IN ('socket','exec')),
  rcon_host      TEXT,
  rcon_port      INTEGER,
  rcon_secret    TEXT,                -- encrypted with secret.key
  data_target    TEXT NOT NULL,       -- container path of the data volume, e.g. /data
  game_port      INTEGER,
  query_port     INTEGER,
  limits_json    TEXT,                -- {cpus: 2, memoryMb: 4096}
  settings       TEXT NOT NULL DEFAULT '{}',  -- template answers (json)
  auto_backup    INTEGER NOT NULL DEFAULT 0,
  backup_keep    INTEGER NOT NULL DEFAULT 3,
  created_at     INTEGER NOT NULL
);
CREATE INDEX idx_games_host ON games (host_id);
CREATE INDEX idx_games_stack ON games (stack_id);

CREATE TABLE backups (
  id         TEXT PRIMARY KEY,
  game_id    TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  path       TEXT NOT NULL,
  bytes      INTEGER NOT NULL,
  reason     TEXT NOT NULL,           -- 'manual'|'scheduled'|'pre-restore'
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_backups_game ON backups (game_id);
