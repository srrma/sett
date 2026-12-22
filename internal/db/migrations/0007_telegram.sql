-- 0007_telegram.sql
-- Telegram joins the notification kinds. SQLite cannot alter a CHECK
-- constraint, so the table is rebuilt with the same rows and the wider list.

CREATE TABLE notifications_new (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('ntfy','discord','slack','smtp','webhook','apprise','telegram')),
  config     TEXT NOT NULL,
  enabled    INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

INSERT INTO notifications_new (id, name, kind, config, enabled, created_at)
  SELECT id, name, kind, config, enabled, created_at FROM notifications;

DROP TABLE notifications;

ALTER TABLE notifications_new RENAME TO notifications;
