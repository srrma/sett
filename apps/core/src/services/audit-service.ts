import type { AppDatabase } from '../db/index.js';
import { auditLog } from '../db/schema.js';
import { newId } from '../ids.js';

export type AuditEntry = {
  userId?: string | null;
  hostId?: string | null;
  action: string;
  target?: string | null;
  detail?: Record<string, unknown>;
  ip?: string | null;
};

/**
 * Every change made through Hearth leaves one row. Secrets never go in
 * `detail`: callers pass ids and state, not env or command output.
 */
export function writeAudit(db: AppDatabase, entry: AuditEntry): void {
  db.insert(auditLog)
    .values({
      id: newId(),
      ts: Date.now(),
      userId: entry.userId ?? null,
      hostId: entry.hostId ?? null,
      action: entry.action,
      target: entry.target ?? null,
      detail: entry.detail ? JSON.stringify(entry.detail) : null,
      ip: entry.ip ?? null,
    })
    .run();
}
