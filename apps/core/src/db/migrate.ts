import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type BetterSqlite3 from 'better-sqlite3';

/** Shipped next to the compiled output; the build copies the SQL across. */
export const migrationsDir = fileURLToPath(new URL('./migrations', import.meta.url));

/**
 * Forward-only, numbered, applied once each, each inside its own transaction.
 * A missing directory means there is nothing to do, not an error.
 */
export function migrate(sqlite: BetterSqlite3.Database, dir = migrationsDir): string[] {
  sqlite.exec(
    'CREATE TABLE IF NOT EXISTS migrations_done (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)',
  );

  const done = new Set(
    (sqlite.prepare('SELECT name FROM migrations_done').all() as { name: string }[]).map(
      (row) => row.name,
    ),
  );

  let files: string[];
  try {
    files = readdirSync(dir)
      .filter((name) => name.endsWith('.sql'))
      .sort();
  } catch {
    return [];
  }

  const applied: string[] = [];
  for (const file of files) {
    if (done.has(file)) continue;
    const sql = readFileSync(join(dir, file), 'utf8');
    sqlite.transaction(() => {
      sqlite.exec(sql);
      sqlite
        .prepare('INSERT INTO migrations_done (name, applied_at) VALUES (?, ?)')
        .run(file, Date.now());
    })();
    applied.push(file);
  }

  return applied;
}
