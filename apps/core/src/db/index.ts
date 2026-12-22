import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';

import { migrate } from './migrate.js';
import * as schema from './schema.js';

export type Database = ReturnType<typeof openDatabase>;

export function openDatabase(path: string) {
  const sqlite = new Database(path);
  // auto_vacuum must be chosen before the first table exists.
  if (path !== ':memory:') sqlite.pragma('auto_vacuum = INCREMENTAL');
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('synchronous = NORMAL');
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('busy_timeout = 5000');

  migrate(sqlite);

  const db = drizzle(sqlite, { schema });
  return { sqlite, db, schema };
}

export { schema };

export type AppDatabase = ReturnType<typeof openDatabase>['db'];
export type AppSqlite = ReturnType<typeof openDatabase>['sqlite'];
