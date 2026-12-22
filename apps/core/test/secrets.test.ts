import { chmodSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { decryptSecret, encryptSecret, loadOrCreateSecretKey } from '../src/security/secrets.js';

describe('secret key', () => {
  const dirs: string[] = [];

  // Each test gets its own folder, and the folder is gone again afterwards.
  const keyDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'hearth-key-'));
    dirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('creates a 0600 key once and reuses it', () => {
    const dir = keyDir();
    const first = loadOrCreateSecretKey(dir);
    const path = join(dir, 'secret.key');

    expect(first.length).toBe(32);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(loadOrCreateSecretKey(dir)).toEqual(first);
  });

  it('round-trips a secret', () => {
    const key = loadOrCreateSecretKey(keyDir());
    const stored = encryptSecret(key, 'rcon-password');

    expect(stored.startsWith('v1:')).toBe(true);
    expect(stored).not.toContain('rcon-password');
    expect(decryptSecret(key, stored)).toBe('rcon-password');
  });

  it('refuses a secret encrypted with a different key', () => {
    const key = loadOrCreateSecretKey(keyDir());
    const other = loadOrCreateSecretKey(keyDir());

    expect(() => decryptSecret(other, encryptSecret(key, 'top secret'))).toThrow();
  });

  it('detects a tampered ciphertext', () => {
    const key = loadOrCreateSecretKey(keyDir());
    const [version, nonce, payload] = encryptSecret(key, 'value').split(':');
    const flip = Buffer.from(payload!, 'base64');
    flip[0] = (flip[0] ?? 0) ^ 0xff;

    expect(() => decryptSecret(key, `${version}:${nonce}:${flip.toString('base64')}`)).toThrow();
  });

  it('explains an unreadable stored secret instead of returning nonsense', () => {
    const key = Buffer.alloc(32);
    expect(() => decryptSecret(key, 'v2:aaa:bbb')).toThrow(/newer version/);
  });

  it('closes a key that a copy or a restore left readable', () => {
    const dir = keyDir();
    loadOrCreateSecretKey(dir);
    const path = join(dir, 'secret.key');
    chmodSync(path, 0o644);
    loadOrCreateSecretKey(dir);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});
