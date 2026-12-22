import { eq, lt } from 'drizzle-orm';

import type { AppDatabase } from '../db/index.js';
import { pairingTokens } from '../db/schema.js';
import { randomToken } from '../ids.js';
import { hashToken } from '../security/sessions.js';

export const PAIRING_TTL_MS = 15 * 60 * 1000;

export type PairingTokenRow = typeof pairingTokens.$inferSelect;

export function createPairingToken(
  db: AppDatabase,
  input: { name?: string | null; ttlSeconds?: number; createdBy?: string | null },
  now = Date.now(),
): { token: string; expiresAt: number; name: string | null } {
  db.delete(pairingTokens).where(lt(pairingTokens.expiresAt, now)).run();
  const ttlSeconds = input.ttlSeconds ?? PAIRING_TTL_MS / 1000;
  const token = randomToken(18);
  const expiresAt = now + ttlSeconds * 1000;
  const name = input.name?.trim() || null;
  db.insert(pairingTokens)
    .values({
      tokenHash: hashToken(token),
      name,
      expiresAt,
      createdAt: now,
      createdBy: input.createdBy ?? null,
    })
    .run();
  return { token, expiresAt, name };
}

export function findPairingToken(
  db: AppDatabase,
  token: string,
  now = Date.now(),
): PairingTokenRow | null {
  const row = db
    .select()
    .from(pairingTokens)
    .where(eq(pairingTokens.tokenHash, hashToken(token)))
    .get();
  if (!row) return null;
  if (row.expiresAt <= now) {
    db.delete(pairingTokens).where(eq(pairingTokens.tokenHash, row.tokenHash)).run();
    return null;
  }
  return row;
}

/** Single use, made certain: false when the token was already gone (used, or expired and cleaned up). */
export function consumePairingToken(db: AppDatabase, tokenHash: string): boolean {
  return db.delete(pairingTokens).where(eq(pairingTokens.tokenHash, tokenHash)).run().changes > 0;
}

export function buildInstallCommand(input: {
  origin: string;
  token: string;
  hubKey: string;
}): string {
  const origin = input.origin.replace(/\/+$/, '');
  return [
    `curl -fsSL ${origin}/install-agent.sh | sudo bash -s --`,
    `--hub ${origin}`,
    `--token ${input.token}`,
    `--key ${input.hubKey}`,
  ].join(' ');
}

/** Only characters that can belong in a URL authority; a Host header is untrusted. */
export function safeOrigin(
  protocol: string,
  hostHeader: string | undefined,
  fallback: string,
): string {
  const host = hostHeader?.trim() ?? '';
  if (!/^[A-Za-z0-9.\-:[\]]+$/.test(host) || host.length > 255) return fallback;
  return `${protocol}://${host}`;
}
