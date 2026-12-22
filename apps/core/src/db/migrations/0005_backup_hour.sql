-- 0005_backup_hour.sql
-- Daily backups at a chosen hour. The rest of the backup settings already
-- live on the games row (auto_backup, backup_keep).

ALTER TABLE games ADD COLUMN backup_hour INTEGER NOT NULL DEFAULT 3;
