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

const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export type AgentKey = {
  privateKey: KeyObject;
  publicKeyBase64: string;
};

/** Creates the agent identity once and keeps it across restarts and re-pairs. */
export function loadOrCreateAgentKey(dir: string): AgentKey {
  const path = join(dir, 'agent.key');
  let privateKey: KeyObject;
  if (existsSync(path)) {
    privateKey = createPrivateKey(readFileSync(path, 'utf8'));
  } else {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const pair = generateKeyPairSync('ed25519');
    privateKey = pair.privateKey;
    writeFileSync(path, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
    chmodSync(path, 0o600);
  }
  const publicKey = createPublicKey(privateKey);
  return {
    privateKey,
    publicKeyBase64: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
  };
}

export function publicKeyFromBase64(value: string): KeyObject | null {
  try {
    return createPublicKey({ key: Buffer.from(value, 'base64'), format: 'der', type: 'spki' });
  } catch {
    return null;
  }
}

/** Accepts either `ssh-ed25519 <b64>` or a base64 SPKI DER public key. */
export function hubKeyObject(value: string): KeyObject {
  const trimmed = value.trim();
  if (trimmed.startsWith('ssh-ed25519')) {
    const blob = Buffer.from(trimmed.slice('ssh-ed25519'.length).trim(), 'base64');
    const algorithm = readSshBytes(blob, 0);
    const key = readSshBytes(blob, algorithm.next);
    if (
      !algorithm.bytes ||
      algorithm.bytes.toString('utf8') !== 'ssh-ed25519' ||
      !key.bytes ||
      key.bytes.length !== 32
    ) {
      throw new Error('That hub key is not an ed25519 key.');
    }
    return createPublicKey({
      key: Buffer.concat([SPKI_ED25519_PREFIX, key.bytes]),
      format: 'der',
      type: 'spki',
    });
  }
  const key = publicKeyFromBase64(trimmed);
  if (!key) throw new Error('That hub key is not readable.');
  return key;
}

function readSshBytes(blob: Buffer, offset: number): { bytes: Buffer | null; next: number } {
  if (blob.length < offset + 4) return { bytes: null, next: blob.length };
  const length = blob.readUInt32BE(offset);
  const start = offset + 4;
  if (blob.length < start + length) return { bytes: null, next: blob.length };
  return { bytes: blob.subarray(start, start + length), next: start + length };
}

export function signNonce(privateKey: KeyObject, nonce: string): string {
  return sign(null, Buffer.from(nonce, 'utf8'), privateKey).toString('base64');
}

export function verifyNonce(publicKey: KeyObject, nonce: string, signature: string): boolean {
  try {
    return verify(null, Buffer.from(nonce, 'utf8'), publicKey, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}

export class HubKeyChangedError extends Error {
  constructor() {
    super(
      'The hub key changed. If you reinstalled Hearth on purpose, run the install command again with --accept-new-hub.',
    );
    this.name = 'HubKeyChangedError';
  }
}

/** The key matched, but nothing showed the peer holds its private half. */
export class HubNotProvenError extends Error {
  constructor() {
    super(
      'Hearth did not sign its challenge with the hub key, so this machine will not connect. ' +
        'Someone may be between this machine and Hearth. If Hearth itself is older than this ' +
        'agent, update Hearth.',
    );
    this.name = 'HubNotProvenError';
  }
}

/** The hub key this agent already trusts, as it was pinned; null on first contact. */
export function pinnedHubKey(pinPath: string): string | null {
  if (!existsSync(pinPath)) return null;
  const pinned = readFileSync(pinPath, 'utf8').trim();
  return pinned.length > 0 ? pinned : null;
}

/** One spelling of a public key, so two in different formats can be compared. */
export function spkiBase64(publicKey: KeyObject): string {
  return publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
}

/** Trust on first use: remember the first hub key, refuse a changed one unless told. */
export function pinHubKey(pinPath: string, hubKey: string, acceptNewHub = false): void {
  if (existsSync(pinPath)) {
    const pinned = readFileSync(pinPath, 'utf8').trim();
    if (pinned === hubKey) return;
    if (!acceptNewHub) throw new HubKeyChangedError();
  }
  mkdirSync(dirname(pinPath), { recursive: true, mode: 0o700 });
  writeFileSync(pinPath, `${hubKey}\n`, { mode: 0o600 });
  chmodSync(pinPath, 0o600);
}

export function agentStatePaths(dataDir: string) {
  return {
    keyDir: join(dataDir, 'agent'),
    hubPin: join(dataDir, 'agent', 'hub.pub'),
    hostToken: join(dataDir, 'agent', 'host.token'),
  };
}
