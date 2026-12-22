import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import Database from 'better-sqlite3';

/**
 * Hearth may only write inside its own data directory, so every path here is
 * built from that root and never from an argument.
 */
export function dataDir(): string {
  // A variable set to nothing would make every path relative to the work dir.
  return process.env.HEARTH_DATA_DIR?.trim() || '/var/lib/hearth';
}

export function databasePath(): string {
  return join(dataDir(), 'hearth.db');
}

/** The file the service unit reads beside the database (`EnvironmentFile=`). */
export function envFilePath(): string {
  return process.env.HEARTH_ENV_FILE?.trim() || '/etc/hearth/hearth.env';
}

const CONFIG_KEYS: Record<string, string> = {
  listen: 'HEARTH_LISTEN',
  bind_lan: 'HEARTH_BIND_LAN',
  data_dir: 'HEARTH_DATA_DIR',
  stacks_dir: 'HEARTH_STACKS_DIR',
  docker_socket: 'HEARTH_DOCKER_SOCKET',
  trust_proxy: 'HEARTH_TRUST_PROXY',
  update_check: 'HEARTH_UPDATE_CHECK',
  retention_raw: 'HEARTH_RETENTION_RAW',
  retention_rollup: 'HEARTH_RETENTION_ROLLUP',
};

/**
 * The documented escape hatch for settings the UI does not expose: one
 * KEY=value line in the service's env file. Comments and other lines stay.
 */
export function setConfig(key: string, value: string): number {
  const name = CONFIG_KEYS[key.trim().toLowerCase()];
  if (!name) {
    console.error(
      `Hearth does not know the setting "${key}". It knows: ${Object.keys(CONFIG_KEYS).join(', ')}.`,
    );
    return 1;
  }
  if (value.includes('\n') || value.includes('\r')) {
    console.error('A setting is one line. Remove the line break and try again.');
    return 1;
  }
  const path = envFilePath();
  let lines: string[] = [];
  try {
    lines = readFileSync(path, 'utf8').split('\n');
    if (lines.at(-1) === '') lines.pop();
  } catch {
    // No file yet: it is created with just this setting.
  }
  const prefix = `${name}=`;
  const index = lines.findIndex((line) => line.startsWith(prefix));
  if (index >= 0) lines[index] = `${prefix}${value}`;
  else lines.push(`${prefix}${value}`);
  mkdirSync(dirname(path), { recursive: true, mode: 0o750 });
  writeFileSync(path, `${lines.join('\n')}\n`, { mode: 0o600 });
  console.log(`Set ${name}=${value} in ${path}. Restart Hearth to use it.`);
  return 0;
}

export function backupDatabase(): number {
  const database = databasePath();
  if (!existsSync(database)) {
    console.log('There is no Hearth database to back up yet.');
    return 0;
  }

  const backups = join(dataDir(), 'backups');
  mkdirSync(backups, { recursive: true, mode: 0o750 });
  const destination = join(backups, `hearth-${Date.now()}.db`);

  const db = new Database(database, { readonly: true });
  try {
    // VACUUM INTO is safe while Hearth runs. The path cannot be a bound value,
    // so single quotes are escaped rather than pasted in raw.
    db.exec(`VACUUM INTO '${destination.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }

  console.log(`Backed up to ${destination}.`);
  return 0;
}

export function restoreDatabase(source: string): number {
  if (!existsSync(source)) {
    console.error(`There is no backup at ${source}. Check the path and try again.`);
    return 1;
  }

  const database = databasePath();
  if (existsSync(database) && databaseInUse(database)) {
    // Copying over a database another process is writing corrupts both.
    console.error('Hearth is still running. Stop it first, then run this again.');
    return 1;
  }

  mkdirSync(dataDir(), { recursive: true, mode: 0o750 });
  copyFileSync(source, database);
  // The write-ahead log and shared-memory files beside the database belong to
  // the database that was there. Left in place, SQLite would replay them over
  // the restored file on the next start.
  for (const sidecar of ['-wal', '-shm', '-journal']) {
    rmSync(`${database}${sidecar}`, { force: true });
  }
  console.log(`Restored the database from ${source}. Start Hearth again to use it.`);
  return 0;
}

/**
 * The lockout escape hatch: an administrator who cannot sign in can re-enable
 * their own account from the machine.
 */
export function unlockAccount(email: string): number {
  const database = databasePath();
  if (!existsSync(database)) {
    console.log('There are no accounts on this machine yet.');
    return 0;
  }

  const db = new Database(database);
  try {
    // Hearth may be writing at this moment; wait briefly instead of failing.
    db.pragma('busy_timeout = 5000');
    const result = db
      .prepare('UPDATE users SET disabled = 0 WHERE email = ?')
      .run(email.trim().toLowerCase());
    if (result.changes === 0) {
      console.log(`No account is disabled for ${email}. Nothing changed.`);
      return 0;
    }
    console.log(`Unlocked ${email}. They can sign in again.`);
    return 0;
  } finally {
    db.close();
  }
}

/**
 * True only when another connection holds the database. A damaged file is not
 * "in use": restoring over it is exactly what the user needs to do.
 */
function databaseInUse(path: string): boolean {
  let probe: InstanceType<typeof Database> | undefined;
  try {
    probe = new Database(path);
    probe.pragma('busy_timeout = 500');
    // A fresh connection takes no lock until it writes, so an idle running
    // Hearth would look stopped. Exclusive locking mode makes the probe
    // contend with it immediately.
    probe.pragma('locking_mode = EXCLUSIVE');
    probe.exec('BEGIN EXCLUSIVE');
    probe.exec('ROLLBACK');
    return false;
  } catch (error) {
    return (error as { code?: string } | null)?.code === 'SQLITE_BUSY';
  } finally {
    probe?.close();
  }
}
