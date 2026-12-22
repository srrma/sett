import { describe, expect, it } from 'vitest';

import { openDatabase } from '../src/db/index.js';
import { auditLog, metricSamples, monitorEvents, monitors } from '../src/db/schema.js';
import { newId } from '../src/ids.js';
import { LOCAL_HOST_ID, ensureLocalHost } from '../src/services/host-service.js';
import { storeSample } from '../src/services/metrics-service.js';
import { runRetention, vacuumIfDue } from '../src/services/retention-service.js';
import { makeSample } from './helpers.js';

describe('retention', () => {
  it('deletes only what is older than the window, in batches', async () => {
    const { db } = openDatabase(':memory:');
    ensureLocalHost(db, null);
    const now = 10_000_000;
    for (let index = 0; index < 20; index += 1) {
      storeSample(db, LOCAL_HOST_ID, makeSample(now - index * 1000));
    }

    const result = await runRetention(db, { rawMs: 5000, batchSize: 3, now });

    expect(result.samplesDeleted).toBe(14);
    expect(db.select().from(metricSamples).all()).toHaveLength(6);
  });

  it('does nothing when everything is inside the window', async () => {
    const { db } = openDatabase(':memory:');
    ensureLocalHost(db, null);
    storeSample(db, LOCAL_HOST_ID, makeSample(9_999_000));

    const result = await runRetention(db, { rawMs: 604_800_000, now: 10_000_000 });

    expect(result.samplesDeleted).toBe(0);
    expect(db.select().from(metricSamples).all()).toHaveLength(1);
  });

  it('vacuums weekly, not on every pass', () => {
    const { db } = openDatabase(':memory:');
    const now = 1_000_000_000;
    expect(vacuumIfDue(db, null, now)).toBe(true);
    expect(vacuumIfDue(db, now, now + 1000)).toBe(false);
    expect(vacuumIfDue(db, now, now + 8 * 24 * 3600_000)).toBe(true);
  });

  it('keeps the audit log to a year and to a row ceiling, oldest first', async () => {
    const { db } = openDatabase(':memory:');
    const now = Date.UTC(2026, 5, 1);
    const day = 24 * 60 * 60 * 1000;
    const insert = (ts: number, action: string): void => {
      db.insert(auditLog)
        .values({
          id: newId(),
          ts,
          action,
          hostId: null,
          userId: null,
          target: null,
          detail: null,
          ip: null,
        })
        .run();
    };
    // Ten rows older than a year, then twenty from the last month.
    for (let index = 0; index < 10; index += 1) insert(now - 400 * day - index * day, 'old');
    for (let index = 0; index < 20; index += 1) insert(now - (20 - index) * day, `recent-${index}`);

    const result = await runRetention(db, {
      rawMs: 30 * day,
      now,
      batchSize: 4,
      auditMaxRows: 8,
    });

    // The old rows go by age; twelve of the twenty recent ones go by the ceiling.
    expect(result.auditDeleted).toBe(22);
    const left = db
      .select()
      .from(auditLog)
      .all()
      .sort((a, b) => a.ts - b.ts);
    expect(left.map((row) => row.action)).toEqual(
      Array.from({ length: 8 }, (_, index) => `recent-${12 + index}`),
    );
  });
});

describe('monitor history retention', () => {
  it('keeps a month of latency history', async () => {
    const { db } = openDatabase(':memory:');
    ensureLocalHost(db, null);
    const now = Date.UTC(2026, 5, 1);
    const day = 24 * 60 * 60 * 1000;
    db.insert(monitors)
      .values({
        id: 'm1',
        hostId: LOCAL_HOST_ID,
        name: 'web',
        kind: 'http',
        target: 'http://127.0.0.1/',
        intervalS: 60,
        retries: 2,
        timeoutMs: 1000,
        enabled: 1,
        status: 'up',
        consecutiveFailures: 0,
        consecutiveSuccesses: 2,
        latencyMs: 3,
        lastCheckedAt: now,
        lastError: null,
        createdAt: now,
      })
      .run();
    for (const age of [1, 40]) {
      db.insert(monitorEvents)
        .values({
          id: newId(),
          monitorId: 'm1',
          ts: now - age * day,
          status: 'up',
          latencyMs: 3,
          message: null,
        })
        .run();
    }
    const result = await runRetention(db, { rawMs: 30 * day, now });
    expect(result.monitorEventsDeleted).toBe(1);
    expect(db.select().from(monitorEvents).all()).toHaveLength(1);
  });
});
