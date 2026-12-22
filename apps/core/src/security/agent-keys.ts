import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type HubKey = {
  privateKey: KeyObject;
  publicKeyBase64: string;
  /**
   * Compact OpenSSH form used in the install command: `ssh-ed25519<base64>`
   * with no space, so the shell sees one token. The agent's parser accepts
   * either that or the standard spaced form.
   */
  publicKeySsh: string;
};

const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function loadOrCreateHubKey(dataDir: string): HubKey {
  const path = join(dataDir, 'hub.key');
  let privateKey: KeyObject;
  if (existsSync(path)) {
    privateKey = createPrivateKey(readFileSync(path, 'utf8'));
  } else {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    privateKey = generateKeyPairSync('ed25519').privateKey;
    writeFileSync(path, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
    chmodSync(path, 0o600);
  }
  const publicKey = createPublicKey(privateKey);
  const der = publicKey.export({ format: 'der', type: 'spki' });
  const raw = der.subarray(der.length - 32);
  const algorithm = Buffer.from('ssh-ed25519');
  const blob = Buffer.concat([uint32(algorithm.length), algorithm, uint32(raw.length), raw]);
  return {
    privateKey,
    publicKeyBase64: der.toString('base64'),
    publicKeySsh: `ssh-ed25519${blob.toString('base64')}`,
  };
}

function uint32(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value, 0);
  return buffer;
}

/** A fresh key pair for tests, never written to disk. */
export function createEphemeralHubKey(): HubKey {
  const privateKey = generateKeyPairSync('ed25519').privateKey;
  return loadFromPrivateKey(privateKey);
}

function loadFromPrivateKey(privateKey: KeyObject): HubKey {
  const publicKey = createPublicKey(privateKey);
  const der = publicKey.export({ format: 'der', type: 'spki' });
  const raw = der.subarray(der.length - 32);
  const algorithm = Buffer.from('ssh-ed25519');
  const blob = Buffer.concat([uint32(algorithm.length), algorithm, uint32(raw.length), raw]);
  return {
    privateKey,
    publicKeyBase64: der.toString('base64'),
    publicKeySsh: `ssh-ed25519${blob.toString('base64')}`,
  };
}

export function parseAgentPublicKey(value: string): KeyObject | null {
  try {
    const key = createPublicKey({ key: Buffer.from(value, 'base64'), format: 'der', type: 'spki' });
    return key.asymmetricKeyType === 'ed25519' ? key : null;
  } catch {
    return null;
  }
}

export function signNonce(privateKey: KeyObject, nonce: string): string {
  return sign(null, Buffer.from(nonce, 'utf8'), privateKey).toString('base64');
}

export function verifyAgentNonce(publicKey: KeyObject, nonce: string, signature: string): boolean {
  try {
    return verify(null, Buffer.from(nonce, 'utf8'), publicKey, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}

export { SPKI_ED25519_PREFIX };
