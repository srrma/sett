import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';

import { AGENT_PROTOCOL } from '@hearth/shared';
import { createEphemeralHubKey } from '../../core/src/security/agent-keys.js';
import { pinHubKey, publicKeyFromBase64, signNonce, verifyNonce } from '../src/keys.js';
import { createAgentLink } from '../src/link.js';
import type { AgentRuntime } from '../src/runtime.js';

const HOST_INFO = {
  os: 'Debian GNU/Linux 12',
  kernel: '6.1.0-28-amd64',
  arch: 'x64',
  cpuModel: 'Test CPU',
  cores: 4,
  memTotal: 16_000_000_000,
  dockerVersion: '27.3.1',
  composeVersion: '2.29.7',
  hostname: 'test-machine',
};

const runtime: AgentRuntime = {
  handlers: {},
  longRunning: [],
  metadata: async () => HOST_INFO,
  dispose() {},
};

async function listen(onConnection: (socket: import('ws').WebSocket) => void): Promise<{
  url: string;
  close(): Promise<void>;
}> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no address');
  server.on('connection', onConnection);
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('the agent checks that the hub holds its key', () => {
  let dir: string | null = null;
  const servers: Array<{ close(): Promise<void> }> = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) await server.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it('refuses a matching key that no signature proves, and never signs for it', async () => {
    dir = mkdtempSync(join(tmpdir(), 'hearth-agent-link-'));
    const pinned = createEphemeralHubKey();
    const impostor = createEphemeralHubKey();
    pinHubKey(join(dir, 'agent', 'hub.pub'), pinned.publicKeySsh);

    // A relay copies the real public key into its own challenge; the second
    // time it even signs, but with a key of its own.
    const nonce = 'n'.repeat(32);
    for (const [index, challenge] of [
      { type: 'challenge', nonce, hubKey: pinned.publicKeySsh },
      {
        type: 'challenge',
        nonce,
        hubKey: pinned.publicKeySsh,
        signature: signNonce(impostor.privateKey, nonce),
      },
    ].entries()) {
      let authFrames = 0;
      const server = await listen((socket) => {
        socket.on('message', (data) => {
          if ((JSON.parse(data.toString()) as { type?: string }).type === 'auth') authFrames += 1;
        });
        socket.send(JSON.stringify(challenge));
      });
      servers.push(server);

      const link = createAgentLink({
        hub: server.url,
        token: 't',
        dataDir: dir,
        runtime: () => {
          throw new Error(`the runtime must not start for challenge ${index}`);
        },
        log: () => undefined,
      });
      link.start();
      await expect(link.waitForReady(400)).rejects.toThrow(/did not sign/i);
      await new Promise((resolve) => setTimeout(resolve, 150));
      // Nothing was signed for whoever sent the challenge, and it is not retried.
      expect(authFrames).toBe(0);
      expect(link.state()).toBe('unauthorized');
      link.stop();
    }
  });

  it('connects to a hub that signs its challenge with the pinned key', async () => {
    dir = mkdtempSync(join(tmpdir(), 'hearth-agent-link-'));
    const pinned = createEphemeralHubKey();
    pinHubKey(join(dir, 'agent', 'hub.pub'), pinned.publicKeySsh);
    const nonce = 'n'.repeat(32);
    let verified: boolean | null = null;

    const server = await listen((socket) => {
      socket.on('message', (data) => {
        const frame = JSON.parse(data.toString()) as {
          type?: string;
          nonce?: string;
          signature?: string;
        };
        if (frame.type !== 'auth') return;
        const key = publicKeyFromBase64(link.agentKey.publicKeyBase64);
        verified = key !== null && verifyNonce(key, nonce, frame.signature ?? '');
        socket.send(
          JSON.stringify({
            type: 'ready',
            hostId: 'h1',
            protocol: AGENT_PROTOCOL,
            serverTime: Date.now(),
            hostToken: 'host-token',
          }),
        );
      });
      socket.send(
        JSON.stringify({
          type: 'challenge',
          nonce,
          hubKey: pinned.publicKeySsh,
          signature: signNonce(pinned.privateKey, nonce),
        }),
      );
    });
    servers.push(server);

    const link = createAgentLink({
      hub: server.url,
      token: 'pairing-token',
      dataDir: dir,
      runtime: () => runtime,
      log: () => undefined,
    });
    link.start();
    await link.waitForReady(2000);
    expect(link.state()).toBe('connected');
    expect(verified).toBe(true);
    // The per-host token from the ready frame replaces the pairing token.
    expect(readFileSync(join(dir, 'agent', 'host.token'), 'utf8').trim()).toBe('host-token');
    link.stop();
  });
});
