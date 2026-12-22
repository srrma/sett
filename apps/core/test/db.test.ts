import { describe, expect, it } from 'vitest';

import { openDatabase } from '../src/db/index.js';
import { migrate } from '../src/db/migrate.js';
import { hosts, metricSamples, users } from '../src/db/schema.js';

describe('database', () => {
  it('creates the tables the milestone needs', () => {
    const { sqlite } = openDatabase(':memory:');
    const tables = (
      sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {
        name: string;
      }[]
    ).map((row) => row.name);

    for (const table of [
      'users',
      'sessions',
      'hosts',
      'metric_samples',
      'settings',
      'migrations_done',
      'stacks',
      'apps',
      'audit_log',
      'pairing_tokens',
    ]) {
      expect(tables).toContain(table);
    }
  });

  it('is safe to run twice', () => {
    const { sqlite } = openDatabase(':memory:');
    expect(migrate(sqlite)).toEqual([]);
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM migrations_done').get()).toEqual({
      count: 7,
    });
  });

  it('round-trips rows through the typed schema', () => {
    const { db } = openDatabase(':memory:');
    const now = Date.now();

    db.insert(users)
      .values({
        id: 'u1',
        email: 'a@home.lan',
        name: 'Alex',
        passwordHash: 'x',
        role: 'admin',
        createdAt: now,
      })
      .run();
    db.insert(hosts)
      .values({ id: 'local', name: 'this-machine', kind: 'local', labels: '{}', createdAt: now })
      .run();
    db.insert(metricSamples)
      .values({ hostId: 'local', ts: now, cpuPct: 12.5, memUsed: 1, memTotal: 2 })
      .run();

    expect(db.select().from(users).get()?.email).toBe('a@home.lan');
    expect(db.select().from(hosts).get()?.kind).toBe('local');
    expect(db.select().from(metricSamples).get()?.cpuPct).toBe(12.5);
  });

  it('keeps one row per host and timestamp', () => {
    const { db } = openDatabase(':memory:');
    db.insert(hosts)
      .values({ id: 'h', name: 'h', kind: 'local', labels: '{}', createdAt: 1 })
      .run();

    db.insert(metricSamples)
      .values({ hostId: 'h', ts: 1000, cpuPct: 1 })
      .onConflictDoNothing()
      .run();
    db.insert(metricSamples)
      .values({ hostId: 'h', ts: 1000, cpuPct: 2 })
      .onConflictDoNothing()
      .run();

    const rows = db.select().from(metricSamples).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.cpuPct).toBe(1);
  });
});
