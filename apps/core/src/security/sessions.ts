import { createHash } from 'node:crypto';
import { eq, lt } from 'drizzle-orm';

import type { AppDatabase } from '../db/index.js';
import { sessions, users } from '../db/schema.js';
import { newId, randomToken } from '../ids.js';

export const SESSION_COOKIE = 'hearth_sid';
export const CSRF_COOKIE = 'hearth_csrf';
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export type Role = 'admin' | 'operator' | 'viewer';

export type SessionUser = {
  id: string;
  email: string;
  name: string;
  role: Role;
};

export type CreatedSession = {
  token: string;
  csrf: string;
  expiresAt: number;
};

/** Only the hash is stored, so a database leak is not a set of live sessions. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function createSession(
  db: AppDatabase,
  userId: string,
  meta: { ip?: string; userAgent?: string; now?: number } = {},
): CreatedSession {
  const now = meta.now ?? Date.now();
  const token = randomToken(32);
  const expiresAt = now + SESSION_TTL_MS;

  db.insert(sessions)
    .values({
      id: newId(),
      userId,
      tokenHash: hashToken(token),
      expiresAt,
      createdAt: now,
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    })
    .run();

  return { token, csrf: randomToken(16), expiresAt };
}

export function resolveSession(
  db: AppDatabase,
  token: string,
  now = Date.now(),
): SessionUser | null {
  const found = db
    .select({
      id: sessions.id,
      expiresAt: sessions.expiresAt,
      userId: users.id,
      email: users.email,
      name: users.name,
      role: users.role,
      disabled: users.disabled,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(eq(sessions.tokenHash, hashToken(token)))
    .get();

  if (!found) return null;
  if (found.expiresAt <= now || found.disabled === 1) {
    db.delete(sessions).where(eq(sessions.id, found.id)).run();
    return null;
  }
  return { id: found.userId, email: found.email, name: found.name, role: found.role as Role };
}

export function destroySession(db: AppDatabase, token: string): void {
  db.delete(sessions)
    .where(eq(sessions.tokenHash, hashToken(token)))
    .run();
}

/** The sweep the retention job runs, so expired rows never accumulate. */
export function deleteExpiredSessions(db: AppDatabase, now = Date.now()): number {
  const result = db.delete(sessions).where(lt(sessions.expiresAt, now)).run();
  return result.changes;
}
