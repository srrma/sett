import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { backupDatabase, databasePath, restoreDatabase, unlockAccount } from '../src/commands.js';
import { openDatabase } from '../src/db/index.js';
import { users } from '../src/db/schema.js';

describe('the command line and the database file', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hearth-cmd-'));
    process.env.HEARTH_DATA_DIR = dir;
  });

  afterEach(() => {
    delete process.env.HEARTH_DATA_DIR;
    rmSync(dir, { recursive: true, force: true });
  });

  it('backs up with VACUUM INTO, and the copy opens', () => {
    const { sqlite } = openDatabase(databasePath());
    sqlite.prepare('CREATE TABLE probe (value TEXT)').run();
    sqlite.prepare('INSERT INTO probe VALUES (?)').run('kept');
    sqlite.close();

    expect(backupDatabase()).toBe(0);

    const [backupFile] = readdirSync(join(dir, 'backups'));
    const backups = new Database(join(dir, 'backups', backupFile ?? ''));
    try {
      expect(backups.prepare('SELECT value FROM probe').get()).toEqual({ value: 'kept' });
    } finally {
      backups.close();
    }
  });

  it('says there is nothing to back up before the first start', () => {
    expect(backupDatabase()).toBe(0);
  });

  it('refuses to restore over a database another process is using', () => {
    const { sqlite } = openDatabase(databasePath());
    sqlite.close();

    const source = join(dir, 'backup.db');
    writeFileSync(source, 'placeholder');

    const holder = new Database(databasePath());
    holder.pragma('journal_mode = WAL');
    holder.exec('BEGIN IMMEDIATE');
    try {
      expect(restoreDatabase(source)).toBe(1);
    } finally {
      holder.exec('ROLLBACK');
      holder.close();
    }

    expect(restoreDatabase(source)).toBe(0);
  });

  it('refuses to restore while Hearth is running but between writes', () => {
    const { sqlite } = openDatabase(databasePath());
    sqlite.prepare('CREATE TABLE probe (value TEXT)').run();
    sqlite.prepare('INSERT INTO probe VALUES (?)').run('live');

    const source = join(dir, 'backup.db');
    writeFileSync(source, 'placeholder');
    try {
      // No transaction is held open: the running process is simply idle.
      expect(restoreDatabase(source)).toBe(1);
    } finally {
      sqlite.close();
    }

    expect(restoreDatabase(source)).toBe(0);
  });

  it('refuses a backup path that does not exist, in plain words', () => {
    expect(restoreDatabase(join(dir, 'nope.db'))).toBe(1);
  });

  it('re-enables a disabled account', () => {
    const { db, sqlite } = openDatabase(databasePath());
    db.insert(users)
      .values({
        id: 'u1',
        email: 'locked@home.lan',
        name: 'Locked',
        passwordHash: 'x',
        role: 'admin',
        disabled: 1,
        createdAt: Date.now(),
      })
      .run();
    sqlite.close();

    expect(unlockAccount('Locked@Home.LAN')).toBe(0);

    const after = new Database(databasePath(), { readonly: true });
    try {
      expect(after.prepare('SELECT disabled FROM users WHERE id = ?').get('u1')).toEqual({
        disabled: 0,
      });
    } finally {
      after.close();
    }
  });
  it('restores without the old write-ahead log, which would otherwise replay', () => {
    const { sqlite } = openDatabase(databasePath());
    sqlite.prepare('CREATE TABLE probe (value TEXT)').run();
    sqlite.prepare('INSERT INTO probe VALUES (?)').run('backed up');
    sqlite.close();
    expect(backupDatabase()).toBe(0);
    const [backupFile] = readdirSync(join(dir, 'backups'));

    // What a crash or a kill leaves behind: log files that belong to the
    // database that was there, not to the one being restored.
    writeFileSync(`${databasePath()}-wal`, 'stale');
    writeFileSync(`${databasePath()}-shm`, 'stale');
    writeFileSync(`${databasePath()}-journal`, 'stale');
    expect(restoreDatabase(join(dir, 'backups', backupFile ?? ''))).toBe(0);
    for (const suffix of ['-wal', '-shm', '-journal']) {
      expect(existsSync(`${databasePath()}${suffix}`)).toBe(false);
    }
    const restored = new Database(databasePath());
    try {
      expect(restored.prepare('SELECT value FROM probe').all()).toEqual([{ value: 'backed up' }]);
    } finally {
      restored.close();
    }
  });

  it('falls back to the default data folder when the variable is set to nothing', () => {
    process.env.HEARTH_DATA_DIR = '';
    expect(databasePath()).toBe('/var/lib/hearth/hearth.db');
    process.env.HEARTH_DATA_DIR = dir;
  });
});
