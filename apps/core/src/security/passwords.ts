import { hash, verify } from '@node-rs/argon2';

/** Argon2id at the OWASP baseline: 19 MiB, 2 passes, one lane. */
const OPTIONS = { memoryCost: 19456, timeCost: 2, parallelism: 1, algorithm: 2 } as const;

export const MIN_PASSWORD_LENGTH = 10;
const MAX_PASSWORD_LENGTH = 200;

export class WeakPasswordError extends Error {}

/**
 * Length is the rule; composition requirements make passwords worse, so there
 * are none.
 */
export function assertPasswordAcceptable(password: string): void {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new WeakPasswordError(`Use at least ${MIN_PASSWORD_LENGTH} characters for the password.`);
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new WeakPasswordError(`Use at most ${MAX_PASSWORD_LENGTH} characters for the password.`);
  }
}

export function hashPassword(password: string): Promise<string> {
  return hash(password, OPTIONS);
}

/** A malformed stored hash answers `false` rather than throwing at the caller. */
export async function verifyPassword(stored: string, password: string): Promise<boolean> {
  try {
    return await verify(stored, password, OPTIONS);
  } catch {
    return false;
  }
}
