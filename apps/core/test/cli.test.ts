import Database from 'better-sqlite3';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { describe as describeCommand, parseArgs, startupFailure } from '../src/cli.js';
import { backupDatabase, restoreDatabase, setConfig } from '../src/commands.js';

describe('command line parsing', () => {
  it('prints the version for --version', () => {
    expect(parseArgs(['--version'])).toEqual({ kind: 'version', detail: false });
  });

  it('prints every version for the version command', () => {
    expect(parseArgs(['version'])).toEqual({ kind: 'version', detail: true });
  });

  it('shows help when asked, and starts the dashboard when given nothing', () => {
    expect(parseArgs([])).toEqual({ kind: 'serve' });
    expect(parseArgs(['--help'])).toEqual({ kind: 'help' });
  });

  it('accepts the database commands', () => {
    expect(parseArgs(['db', 'backup'])).toEqual({ kind: 'db-backup' });
    expect(parseArgs(['db', 'restore', '/tmp/x.db'])).toEqual({
      kind: 'db-restore',
      source: '/tmp/x.db',
    });
  });

  it('reports a restore without a file in plain words', () => {
    const command = parseArgs(['db', 'restore']);
    expect(command.kind).toBe('error');
    expect(describeCommand(command)).toContain('Say which backup to restore');
  });

  it('accepts the user unlock command and requires an address', () => {
    expect(parseArgs(['user', 'unlock', 'you@home.lan'])).toEqual({
      kind: 'user-unlock',
      email: 'you@home.lan',
    });
    const missing = parseArgs(['user', 'unlock']);
    expect(missing.kind).toBe('error');
    expect(describeCommand(missing)).toContain('Say which account to unlock');
  });

  it('accepts config set and requires a key and a value', () => {
    expect(parseArgs(['config', 'set', 'listen', ':9000'])).toEqual({
      kind: 'config-set',
      key: 'listen',
      value: ':9000',
    });
    const missing = parseArgs(['config', 'set', 'listen']);
    expect(missing.kind).toBe('error');
    expect(describeCommand(missing)).toContain('hearth config set');
  });

  it('changes one line of the service env file and keeps the rest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hearth-env-'));
    const file = join(dir, 'hearth.env');
    writeFileSync(file, '# keep me\nHEARTH_LISTEN=:8080\nHEARTH_BIND_LAN=true\n');
    process.env.HEARTH_ENV_FILE = file;
    try {
      expect(setConfig('listen', ':9000')).toBe(0);
      expect(setConfig('bind_lan', 'false')).toBe(0);
      expect(readFileSync(file, 'utf8')).toBe(
        '# keep me\nHEARTH_LISTEN=:9000\nHEARTH_BIND_LAN=false\n',
      );
      expect(setConfig('nonsense', 'x')).toBe(1);
      expect(setConfig('listen', 'a\nb')).toBe(1);
    } finally {
      delete process.env.HEARTH_ENV_FILE;
    }
  });

  it('backs up the database and restores it, dropping the old sidecars', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hearth-db-'));
    const previous = process.env.HEARTH_DATA_DIR;
    process.env.HEARTH_DATA_DIR = dir;
    try {
      const first = new Database(join(dir, 'hearth.db'));
      first.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('before')");
      first.close();

      expect(backupDatabase()).toBe(0);
      const archive = readdirSync(join(dir, 'backups')).find((name) => name.endsWith('.db'));
      expect(archive).toBeTruthy();

      const live = new Database(join(dir, 'hearth.db'));
      live.pragma('journal_mode = WAL');
      live.exec("INSERT INTO t VALUES ('after')");
      live.close();
      // A leftover WAL, as a crash would leave it: the restore must remove it.
      writeFileSync(join(dir, 'hearth.db-wal'), 'stale');
      writeFileSync(join(dir, 'hearth.db-shm'), 'stale');

      expect(restoreDatabase(join(dir, 'backups', archive as string))).toBe(0);
      const restored = new Database(join(dir, 'hearth.db'), { readonly: true });
      expect(restored.prepare('SELECT v FROM t').all()).toEqual([{ v: 'before' }]);
      restored.close();
      expect(existsSync(join(dir, 'hearth.db-wal'))).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.HEARTH_DATA_DIR;
      else process.env.HEARTH_DATA_DIR = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('names an unknown command and points at the help', () => {
    const command = parseArgs(['frobnicate']);
    expect(command.kind).toBe('error');
    expect(describeCommand(command)).toContain('frobnicate');
    expect(describeCommand(command)).toContain('hearth --help');
  });

  it('explains a failure to start in plain words', () => {
    expect(startupFailure({ code: 'EADDRINUSE' })).toContain('already in use');
    expect(startupFailure({ code: 'EACCES' })).toContain('not allowed');
    expect(startupFailure({ code: 'ENOSPC' })).toContain('disk is full');
    expect(startupFailure(new Error('boom'))).toContain('could not start');
  });
});
