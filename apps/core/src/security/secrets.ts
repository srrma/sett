import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const KEY_BYTES = 32;
const NONCE_BYTES = 12;

/**
 * One AES-256-GCM key per installation, created on first boot. Losing it means
 * re-entering the secrets it protects, which is why it is never derived from
 * the database.
 */
export function loadOrCreateSecretKey(dataDir: string): Buffer {
  const path = join(dataDir, 'secret.key');
  if (existsSync(path)) {
    const key = readFileSync(path);
    if (key.length !== KEY_BYTES) {
      throw new Error(
        `The secret key at ${path} is the wrong size. Restore it from a backup, or delete it to start over (which loses saved passwords).`,
      );
    }
    // A restore from a backup or a copy made by hand can leave the key readable
    // by every account on the machine; it is closed again on every start.
    try {
      chmodSync(path, 0o600);
    } catch {
      // A file system without modes has nothing to tighten.
    }
    return key;
  }

  const key = randomBytes(KEY_BYTES);
  writeFileSync(path, key, { mode: 0o600 });
  chmodSync(path, 0o600);
  return key;
}

/** `v1:<nonce_b64>:<ciphertext_b64>`. */
export function encryptSecret(key: Buffer, plaintext: string): string {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${nonce.toString('base64')}:${Buffer.concat([ciphertext, tag]).toString('base64')}`;
}

export function decryptSecret(key: Buffer, stored: string): string {
  const [version, nonceB64, payloadB64] = stored.split(':');
  if (version !== 'v1' || !nonceB64 || !payloadB64) {
    throw new Error(
      'This secret was written by a newer version of Hearth and cannot be read here.',
    );
  }
  const payload = Buffer.from(payloadB64, 'base64');
  const nonce = Buffer.from(nonceB64, 'base64');
  const ciphertext = payload.subarray(0, payload.length - 16);
  const tag = payload.subarray(payload.length - 16);

  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}
