import { describe, expect, it } from 'vitest';

import {
  WeakPasswordError,
  assertPasswordAcceptable,
  hashPassword,
  verifyPassword,
} from '../src/security/passwords.js';

describe('passwords', () => {
  it('hashes with argon2id and verifies', async () => {
    const stored = await hashPassword('correct horse battery staple');
    expect(stored.startsWith('$argon2id$')).toBe(true);
    expect(await verifyPassword(stored, 'correct horse battery staple')).toBe(true);
    expect(await verifyPassword(stored, 'wrong horse battery staple')).toBe(false);
  });

  it('answers false for a stored hash it cannot read', async () => {
    expect(await verifyPassword('not-a-hash', 'anything')).toBe(false);
  });

  it('requires ten characters and says so plainly', () => {
    expect(() => assertPasswordAcceptable('short')).toThrow(WeakPasswordError);
    expect(() => assertPasswordAcceptable('short')).toThrow(/at least 10 characters/);
    expect(() => assertPasswordAcceptable('a'.repeat(201))).toThrow(/at most 200 characters/);
    expect(() => assertPasswordAcceptable('ten chars!')).not.toThrow();
  });
});
