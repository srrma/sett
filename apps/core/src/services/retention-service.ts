import { sql } from 'drizzle-orm';

import type { AppDatabase } from '../db/index.js';
import { deleteExpiredSessions } from '../security/sessions.js';

export type RetentionOptions = {
  rawMs: number;
  batchSize?: number;
  now?: number;
  /** The audit log's row ceiling; the shipped value unless a test says otherwise. */
  auditMaxRows?: number;
};

export type RetentionResult = {
  samplesDeleted: number;
  sessionsDeleted: number;
  auditDeleted: number;
  monitorEventsDeleted: number;
};

/** The audit log keeps a year, and never more than this many rows: past it, the oldest go. */
export const AUDIT_RETENTION_MS = 365 * 24 * 60 * 60 * 1000;
export const AUDIT_MAX_ROWS = 200_000;

/** Deletes in batches, pausing between them, so a slow disk never blocks the event loop. */
async function deleteInBatches(
  db: AppDatabase,
  statement: ReturnType<typeof sql>,
  batchSize: number,
): Promise<number> {
  let deleted = 0;
  for (;;) {
    const changes = db.run(statement).changes ?? 0;
    deleted += changes;
    if (changes < batchSize) break;
    await pause(10);
  }
  return deleted;
}

/**
 * Deletes in batches, pausing between them, so a slow disk never blocks the
 * event loop for long: the UI keeps answering while old history goes away.
 */
export async function runRetention(
  db: AppDatabase,
  options: RetentionOptions,
): Promise<RetentionResult> {
  const now = options.now ?? Date.now();
  const cutoff = now - options.rawMs;
  const batchSize = options.batchSize ?? 5000;

  const samplesDeleted = await deleteInBatches(
    db,
    sql`
      DELETE FROM metric_samples
      WHERE rowid IN (SELECT rowid FROM metric_samples WHERE ts < ${cutoff} LIMIT ${batchSize})
    `,
    batchSize,
  );

  // The audit log has no foreign key to prune by, so it is bounded by age and
  // by size: a console left open writes a row per command, and a log that only
  // grows would take the disk with it.
  const auditCutoff = now - AUDIT_RETENTION_MS;
  let auditDeleted = await deleteInBatches(
    db,
    sql`
      DELETE FROM audit_log
      WHERE rowid IN (SELECT rowid FROM audit_log WHERE ts < ${auditCutoff} LIMIT ${batchSize})
    `,
    batchSize,
  );
  const auditMaxRows = options.auditMaxRows ?? AUDIT_MAX_ROWS;
  let rows = countAudit(db);
  while (rows > auditMaxRows) {
    const excess = Math.min(rows - auditMaxRows, batchSize);
    const result = db.run(sql`
      DELETE FROM audit_log
      WHERE rowid IN (SELECT rowid FROM audit_log ORDER BY ts ASC, rowid ASC LIMIT ${excess})
    `);
    const changes = result.changes ?? 0;
    auditDeleted += changes;
    if (changes === 0) break;
    rows -= changes;
    await pause(10);
  }

  const sessionsDeleted = deleteExpiredSessions(db, now);
  // Latency history for monitors is useful for a month, not for ever.
  const monitorEventsDeleted = await deleteInBatches(
    db,
    sql`
      DELETE FROM monitor_events
      WHERE rowid IN (
        SELECT rowid FROM monitor_events WHERE ts < ${now - 30 * 24 * 60 * 60 * 1000} LIMIT ${batchSize}
      )
    `,
    batchSize,
  );
  return { samplesDeleted, sessionsDeleted, auditDeleted, monitorEventsDeleted };
}

function countAudit(db: AppDatabase): number {
  const row = db.all<{ total: number }>(sql`SELECT COUNT(*) AS total FROM audit_log`)[0];
  return row?.total ?? 0;
}

/** Weekly, and cheap because the database is in incremental auto-vacuum mode. */
export function vacuumIfDue(
  db: AppDatabase,
  lastVacuumMs: number | null,
  now = Date.now(),
  intervalMs = 7 * 24 * 60 * 60 * 1000,
): boolean {
  if (lastVacuumMs !== null && now - lastVacuumMs < intervalMs) return false;
  db.run(sql`PRAGMA incremental_vacuum`);
  return true;
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
