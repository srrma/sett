import { randomBytes } from 'node:crypto';

/**
 * Short, URL-safe, unguessable ids for rows we create ourselves. Twelve
 * characters is what the data model uses for every text primary key.
 */
export function newId(bytes = 9): string {
  return randomBytes(bytes).toString('base64url').slice(0, 12);
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}
