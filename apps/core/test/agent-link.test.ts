import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';

import { AGENT_PROTOCOL, AGENT_SUBPROTOCOL } from '@hearth/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';

import { hubKeyObject, spkiBase64, verifyNonce } from '../../agent/src/keys.js';
import { createAgentHub } from '../src/ws/agent.js';
import { buildServer } from '../src/http/server.js';
import { makeSample, makeContext, type TestContext } from './helpers.js';

const PASSWORD = 'a-long-test-password';

type AgentKey = { privateKey: KeyObject; publicKey: string };

function makeAgentKey(): AgentKey {
  const pair = generateKeyPairSync('ed25519');
  return {
    privateKey: pair.privateKey as KeyObject,
    publicKey: (pair.publicKey.export({ format: 'der', type: 'spki' }) as Buffer).toString(
      'base64',
    ),
  };
}

const HOST_INFO = {
  os: 'Ubuntu 24.04 LTS',
  kernel: '6.8.0-40-generic',
  arch: 'x64',
  cpuModel: 'Test CPU',
  cores: 2,
  memTotal: 4_000_000_000,
  dockerVersion: '27.3.1',
  composeVersion: '2.29.7',
  hostname: 'node',
};

type FakeRemote = {
  restarts: string[];
  containerState: string;
  socket: WebSocket;
  hostId: string;
  hostToken: string | null;
  challenge: Record<string, unknown> | null;
};

type ConnectOptions = {
  url: string;
  token: string;
  key: AgentKey;
  /** The hub key this agent already trusts; the challenge must be signed by it. */
  hubKey?: string;
  /** How many containers `apps.list` answers with. */
  containers?: number;
  /** Requests this agent never answers, like a machine that has hung. */
  silentMethods?: string[];
};

/** A container row with the labels Docker really attaches, about 700 bytes as JSON. */
function containerAt(index: number): Record<string, unknown> {
  const id = String(index).padStart(4, '0');
  return {
    id: index.toString(16).padStart(64, '0'),
    name: `project-${id}-web-1`,
    image: 'ghcr.io/example/some-service:1.27-alpine',
    imageDigest: null,
    state: 'running',
    health: 'healthy',
    exitCode: null,
    ports: [{ privatePort: 8080, publicPort: 18000 + index, type: 'tcp' }],
    labels: {
      'com.docker.compose.project': `project-${id}`,
      'com.docker.compose.service': 'web',
      'com.docker.compose.project.environment': 'production',
      'com.docker.compose.project.working_dir': `/opt/hearth/stacks/project-${id}`,
      'com.docker.compose.project.config_files': `/opt/hearth/stacks/project-${id}/compose.yaml`,
      'com.docker.compose.container-number': '1',
      'com.docker.compose.version': '2.29.7',
      'com.docker.compose.depends_on': 'db:service_started:true',
      'hearth.managed': 'true',
    },
    createdAt: 1_765_000_000,
    startedAt: 1_765_000_100,
  };
}

function connectAgent(options: ConnectOptions): Promise<FakeRemote> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${options.url}/api/v1/agent`, AGENT_SUBPROTOCOL, {
      headers: {
        'x-hearth-token': options.token,
        'x-hearth-agent-key': options.key.publicKey,
        'x-hearth-protocol': String(AGENT_PROTOCOL),
      },
    });
    const remote: FakeRemote = {
      restarts: [],
      containerState: 'running',
      socket: ws,
      hostId: '',
      hostToken: null,
      challenge: null,
    };
    let settled = false;
    const fail = (error: Error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    };
    ws.on('unexpected-response', (_request, response) => {
      fail(new Error(`status ${response.statusCode}`));
      response.resume();
      ws.terminate();
    });
    ws.on('error', (error) => {
      if (!settled) fail(error);
    });
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        return;
      }
      if (parsed.type === 'challenge' && typeof parsed.nonce === 'string') {
        remote.challenge = parsed;
        if (options.hubKey) {
          // What the real agent does: a key it trusts must sign the nonce.
          const hub = hubKeyObject(options.hubKey);
          if (
            typeof parsed.hubKey !== 'string' ||
            spkiBase64(hubKeyObject(parsed.hubKey)) !== spkiBase64(hub) ||
            typeof parsed.signature !== 'string' ||
            !verifyNonce(hub, parsed.nonce, parsed.signature)
          ) {
            fail(new Error('the hub did not prove its key'));
            ws.close();
            return;
          }
        }
        const signature = sign(
          null,
          Buffer.from(parsed.nonce, 'utf8'),
          options.key.privateKey,
        ).toString('base64');
        ws.send(
          JSON.stringify({
            type: 'auth',
            nonce: parsed.nonce,
            signature,
            host: HOST_INFO,
          }),
        );
        return;
      }
      if (parsed.type === 'ready' && typeof parsed.hostId === 'string') {
        remote.hostId = parsed.hostId;
        remote.hostToken = typeof parsed.hostToken === 'string' ? parsed.hostToken : null;
        if (!settled) {
          settled = true;
          resolve(remote);
        }
        return;
      }
      if (parsed.jsonrpc === '2.0' && 'id' in parsed && typeof parsed.method === 'string') {
        const id = parsed.id;
        const reply = (result: unknown) => ws.send(JSON.stringify({ jsonrpc: '2.0', id, result }));
        const failRpc = (code: number, message: string) =>
          ws.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }));
        switch (parsed.method) {
          case 'host.info':
            reply(HOST_INFO);
            break;
          case 'host.statsOnce':
            reply(makeSample(Date.now()));
            break;
          case 'docker.ping':
            reply({ ok: true });
            break;
          case 'apps.list':
            if (options.containers) {
              reply(Array.from({ length: options.containers }, (_, index) => containerAt(index)));
              break;
            }
            reply([
              {
                id: 'app1',
                name: 'web',
                image: 'nginx:1.27-alpine',
                imageDigest: null,
                state: remote.containerState,
                health: 'none',
                exitCode: null,
                ports: [],
                labels: {},
                createdAt: 1,
                startedAt: 2,
              },
            ]);
            break;
          case 'apps.inspect':
            reply({
              id: 'app1',
              name: 'web',
              image: 'nginx:1.27-alpine',
              imageDigest: null,
              state: remote.containerState,
              health: 'none',
              exitCode: null,
              ports: [],
              labels: {},
              createdAt: 1,
              startedAt: 2,
              limits: { nanoCpus: null, memory: null, memorySwap: null, pidsLimit: null },
              env: [],
              mounts: [],
            });
            break;
          case 'apps.restart':
            remote.restarts.push('apps.restart');
            remote.containerState = 'running';
            reply({ state: 'running' });
            break;
          case 'apps.stats':
            reply({
              ts: Date.now(),
              cpuPct: 1,
              memUsed: 2,
              memLimit: null,
              netRxBps: 0,
              netTxBps: 0,
              blkReadBps: 0,
              blkWriteBps: 0,
              rxTotal: 0,
              txTotal: 0,
              readTotal: 0,
              writeTotal: 0,
            });
            break;
          case 'net.ports':
            reply({ used: [], free: [] });
            break;
          default:
            if (options.silentMethods?.includes(parsed.method)) break;
            failRpc(-32601, 'Unknown method.');
        }
      }
    });
  });
}

function waitForUnauthorized(options: ConnectOptions): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${options.url}/api/v1/agent`, AGENT_SUBPROTOCOL, {
      headers: {
        'x-hearth-token': options.token,
        'x-hearth-agent-key': options.key.publicKey,
        'x-hearth-protocol': String(AGENT_PROTOCOL),
      },
    });
    ws.on('unexpected-response', (_request, response) => {
      response.resume();
      ws.terminate();
      resolve(response.statusCode ?? 0);
    });
    ws.on('open', () => {
      ws.close();
      reject(new Error('expected the connection to be refused'));
    });
    ws.on('error', () => undefined);
  });
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(check: () => Promise<T | null | undefined>, label: string): Promise<T> {
  for (let i = 0; i < 100; i += 1) {
    const value = await check();
    if (value) return value;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${label}`);
}

type Harness = {
  app: FastifyInstance;
  test: TestContext;
  url: string;
  auth: string;
  cleanup(): Promise<void>;
};

async function withHub(
  run: (hub: Harness) => Promise<void>,
  options: { rpcTimeoutMs?: number } = {},
): Promise<void> {
  const test = makeContext();
  if (options.rpcTimeoutMs) {
    test.ctx.agentHub = createAgentHub({
      db: test.db,
      events: test.ctx.events,
      registry: test.ctx.registry,
      hubKey: test.ctx.hubKey,
      rpcTimeoutMs: options.rpcTimeoutMs,
    });
  }
  const app = await buildServer(test.ctx, { logger: false });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('server did not listen');
  const setup = await app.inject({
    method: 'POST',
    url: '/api/v1/setup/admin',
    payload: { email: 'admin@home.lan', name: 'Admin', password: PASSWORD },
    remoteAddress: '192.0.2.10',
  });
  if (setup.statusCode !== 201) throw new Error(`setup failed: ${setup.body}`);
  const raw = setup.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  const auth = list.map((cookie) => cookie.split(';')[0]).join('; ');

  const cleanup = async () => {
    test.ctx.agentHub.closeAll();
    test.ctx.registry.close();
    await app.close();
  };
  try {
    await run({ app, test, url: `ws://127.0.0.1:${address.port}`, auth, cleanup });
  } finally {
    await cleanup();
  }
}

const sockets: WebSocket[] = [];
afterEach(() => {
  for (const socket of sockets.splice(0)) socket.close();
});

describe('remote agent connection', () => {
  it('agent_reconnect_after_drop_does_not_duplicate_registration', async () => {
    await withHub(async ({ app, url, auth }) => {
      const headers = { cookie: auth, 'x-hearth-csrf': '1' };
      const pairing = await app.inject({
        method: 'POST',
        url: '/api/v1/hosts/pairing',
        headers,
        payload: { name: 'node' },
      });
      expect(pairing.statusCode).toBe(201);
      const pairingBody = pairing.json() as {
        token: string;
        installCommand: string;
        expiresAt: number;
      };
      expect(pairingBody.installCommand).toContain(pairingBody.token);
      expect(pairingBody.installCommand).toContain('/install-agent.sh');

      const installer = await app.inject({ url: '/install-agent.sh' });
      expect(installer.statusCode).toBe(200);
      expect(installer.headers['content-type']).toContain('shellscript');
      expect(installer.body).toContain('--hub');

      const key = makeAgentKey();
      const first = await connectAgent({
        url,
        token: pairingBody.token,
        key,
      });
      sockets.push(first.socket);
      expect(first.hostToken).toBeTruthy();

      // The pairing token is one-use.
      expect(await waitForUnauthorized({ url, token: pairingBody.token, key })).toBe(401);

      const host = await waitFor(async () => {
        const response = await app.inject({ url: `/api/v1/hosts/${first.hostId}`, headers });
        if (response.statusCode !== 200) return null;
        return response.json() as {
          name: string;
          osName: string;
          kernel: string;
          dockerVersion: string;
          status: string;
        };
      }, 'paired host');
      expect(host.name).toBe('node');
      expect(host.osName).toBe('Ubuntu 24.04 LTS');
      expect(host.kernel).toBe('6.8.0-40-generic');
      expect(host.dockerVersion).toBe('27.3.1');

      const apps = await waitFor(async () => {
        const response = await app.inject({
          url: `/api/v1/hosts/${first.hostId}/apps`,
          headers,
        });
        if (response.statusCode !== 200) return null;
        const body = response.json() as { id: string; name: string }[];
        return body.length === 1 ? body : null;
      }, 'remote app list');
      expect(apps[0]?.name).toBe('web');

      const restart = await app.inject({
        method: 'POST',
        url: '/api/v1/apps/app1/restart',
        headers,
        payload: { timeoutSeconds: 5 },
      });
      expect(restart.statusCode).toBe(200);
      expect(first.restarts).toEqual(['apps.restart']);

      // Drop the socket: the host goes offline, then reconnects with the same
      // host token and must not create a second row.
      first.socket.close();
      await waitFor(async () => {
        const response = await app.inject({ url: `/api/v1/hosts/${first.hostId}`, headers });
        return response.json().status === 'offline' ? true : null;
      }, 'offline status');

      const second = await connectAgent({
        url,
        token: first.hostToken ?? '',
        key,
      });
      sockets.push(second.socket);
      expect(second.hostId).toBe(first.hostId);

      const list = await app.inject({ url: '/api/v1/hosts', headers });
      expect(list.statusCode).toBe(200);
      const hosts = list.json() as { id: string; kind: string }[];
      expect(hosts.filter((entry) => entry.kind === 'agent')).toHaveLength(1);

      const revoked = await app.inject({
        method: 'DELETE',
        url: `/api/v1/hosts/${first.hostId}`,
        headers,
      });
      expect(revoked.statusCode).toBe(204);
      expect(await waitForUnauthorized({ url, token: first.hostToken ?? '', key })).toBe(401);
    });
  }, 15_000);

  it('agent_with_revoked_token_is_refused', async () => {
    await withHub(async ({ app, url, auth }) => {
      const headers = { cookie: auth, 'x-hearth-csrf': '1' };
      const pairing = await app.inject({
        method: 'POST',
        url: '/api/v1/hosts/pairing',
        headers,
        payload: {},
      });
      const { token } = pairing.json() as { token: string };
      const key = makeAgentKey();
      const remote = await connectAgent({ url, token, key });
      sockets.push(remote.socket);
      const hostToken = remote.hostToken ?? '';
      expect(hostToken.length).toBeGreaterThan(0);

      const removed = await app.inject({
        method: 'DELETE',
        url: `/api/v1/hosts/${remote.hostId}`,
        headers,
      });
      expect(removed.statusCode).toBe(204);
      expect(await waitForUnauthorized({ url, token: hostToken, key })).toBe(401);
      // The local machine cannot be removed.
      const local = await app.inject({ method: 'DELETE', url: '/api/v1/hosts/local', headers });
      expect(local.statusCode).toBe(422);
    });
  }, 15_000);
});

async function pair(app: FastifyInstance, auth: string): Promise<string> {
  const pairing = await app.inject({
    method: 'POST',
    url: '/api/v1/hosts/pairing',
    headers: { cookie: auth, 'x-hearth-csrf': '1' },
    payload: { name: 'node' },
  });
  if (pairing.statusCode !== 201) throw new Error(`pairing failed: ${pairing.body}`);
  return (pairing.json() as { token: string }).token;
}

describe('the agent link under load', () => {
  it('hub_signs_its_challenge_with_the_key_it_names', async () => {
    await withHub(async ({ app, url, auth, test }) => {
      const remote = await connectAgent({
        url,
        token: await pair(app, auth),
        key: makeAgentKey(),
        hubKey: test.ctx.hubKey.publicKeySsh,
      });
      expect(remote.challenge?.hubKey).toBe(test.ctx.hubKey.publicKeySsh);
      expect(typeof remote.challenge?.signature).toBe('string');
      // The agent accepted the challenge, so the host is registered.
      const services = await waitFor(
        async () => test.ctx.registry.get(remote.hostId),
        'the host to be registered',
      );
      expect(services.connected).toBe(true);
      remote.socket.close();
    });
  });

  it('carries_a_reply_larger_than_64_KiB_without_dropping_the_link', async () => {
    await withHub(async ({ app, url, auth, test }) => {
      const remote = await connectAgent({
        url,
        token: await pair(app, auth),
        key: makeAgentKey(),
        hubKey: test.ctx.hubKey.publicKeySsh,
        containers: 150,
      });
      const services = await waitFor(
        async () => test.ctx.registry.get(remote.hostId),
        'the host to be registered',
      );
      // About 100 KB as one JSON message: enough to cut the link off at the old 64 KiB limit.
      const apps = await services.client.listApps();
      expect(apps).toHaveLength(150);
      expect(JSON.stringify(apps).length).toBeGreaterThan(64 * 1024);
      // And the machine is still there afterwards.
      expect(test.ctx.registry.get(remote.hostId)?.connected).toBe(true);
      remote.socket.close();
    });
  });

  it('gives_up_on_a_stream_a_machine_never_opens', { timeout: 10_000 }, async () => {
    await withHub(
      async ({ app, url, auth, test }) => {
        const remote = await connectAgent({
          url,
          token: await pair(app, auth),
          key: makeAgentKey(),
          silentMethods: ['apps.logs'],
        });
        const services = await waitFor(
          async () => test.ctx.registry.get(remote.hostId),
          'the host to be registered',
        );
        const started = Date.now();
        await expect(
          services.client.followAppLogs(
            'app1',
            { tail: 10 },
            {
              onLine() {},
              onEnd() {},
              onError() {},
            },
          ),
        ).rejects.toThrow(/took too long/);
        expect(Date.now() - started).toBeLessThan(5_000);
        remote.socket.close();
      },
      { rpcTimeoutMs: 300 },
    );
  });
});
