import type { ContainerDetail, ContainerSummary } from '@hearth/agent/docker';
import type { FastifyInstance } from 'fastify';
import { WebSocket } from 'ws';
import { describe, expect, it } from 'vitest';

import { decodeStreamFrame } from '@hearth/shared';

import { auditLog, users } from '../src/db/schema.js';
import { buildServer } from '../src/http/server.js';
import { newId } from '../src/ids.js';
import { hashPassword } from '../src/security/passwords.js';
import { makeContext, type TestContext } from './helpers.js';

const PASSWORD = 'another-long-password';

const container: ContainerSummary = {
  id: 'b'.repeat(64),
  name: 'm2web',
  image: 'nginx:1.27-alpine',
  imageDigest: 'sha256:abcdef',
  state: 'running',
  health: 'healthy',
  exitCode: null,
  ports: [{ privatePort: 80, publicPort: 18080, type: 'tcp' }],
  labels: {},
  createdAt: 1_765_000_000_000,
  startedAt: 1_765_000_001_000,
};

function fakeAgent(): TestContext['ctx']['agent'] {
  const state = { ...container };
  return {
    async hostInfo() {
      throw new Error('unused');
    },
    async statsOnce() {
      throw new Error('unused');
    },
    async ping() {
      return { ok: true };
    },
    async dockerPing() {
      return { ok: true };
    },
    async listApps() {
      return [state];
    },
    async inspectApp(): Promise<ContainerDetail> {
      return {
        ...state,
        limits: { nanoCpus: null, memory: 512_000_000, memorySwap: null, pidsLimit: null },
        env: [{ key: 'DB_PASSWORD', value: '••••', redacted: true }],
        mounts: [],
      };
    },
    async startApp() {
      state.state = 'running';
    },
    async stopApp() {
      state.state = 'exited';
    },
    async restartApp() {},
    async pauseApp() {
      state.state = 'paused';
    },
    async unpauseApp() {
      state.state = 'running';
    },
    async removeApp() {},
    async appLogs() {
      return [
        { stream: 'stdout', text: 'out' },
        { stream: 'stderr', text: 'err' },
      ];
    },
    async followAppLogs(_id, _options, handlers) {
      setTimeout(() => {
        handlers.onLine({ stream: 'stdout', text: 'live line' });
        handlers.onEnd();
      }, 5);
      return { stop() {} };
    },
    async openTerminalApp() {
      throw new Error('unused');
    },
    async listeningPorts() {
      return [];
    },
    async sendConsoleInput() {},
    async gameRcon() {
      return '';
    },
    async fsList(_scope, path) {
      return { path, entries: [] };
    },
    async fsRead(_scope, path) {
      return { path, content: '', encoding: 'utf8', truncated: false, binary: false, size: 0 };
    },
    async fsWrite() {
      return { ok: true };
    },
    async fsMkdir() {
      return { ok: true };
    },
    async fsRename() {
      return { ok: true };
    },
    async fsDelete() {
      return { ok: true };
    },
    async fsZip() {
      return { ok: true };
    },
    async fsUnzip() {
      return { ok: true };
    },
    async gameConfigRead() {
      return { raw: '', document: null };
    },
    async gameConfigWrite() {
      return { ok: true };
    },
    async backupCreate() {
      return { path: '', bytes: 0 };
    },
    async backupDelete() {},
    async backupPrune() {
      return [];
    },
    async backupRestore() {
      return { previousDataPath: null };
    },
    async fsUpload() {
      return { ok: true };
    },
    async fsDownload() {
      return { stop() {} };
    },
    async tagImage() {},
    async imageDigest() {
      return null;
    },
    async appStats() {
      return {
        ts: Date.now(),
        cpuPct: 4.2,
        memUsed: 10_000_000,
        memLimit: null,
        netRxBps: 0,
        netTxBps: 0,
        blkReadBps: 0,
        blkWriteBps: 0,
        rxTotal: 0,
        txTotal: 0,
        readTotal: 0,
        writeTotal: 0,
      };
    },
  };
}

async function withApps<T>(
  role: 'admin' | 'operator' | 'viewer',
  run: (app: FastifyInstance, cookies: string, test: TestContext) => Promise<T>,
): Promise<T> {
  const test = makeContext({ agent: fakeAgent() });
  test.ctx.db
    .insert(users)
    .values({
      id: newId(),
      email: `${role}@home.lan`,
      name: role,
      passwordHash: await hashPassword(PASSWORD),
      role,
      createdAt: Date.now(),
    })
    .run();
  await test.ctx.apps.sync();
  const app = await buildServer(test.ctx, { logger: false });

  try {
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: `${role}@home.lan`, password: PASSWORD },
      remoteAddress: '192.0.2.30',
    });
    const cookies = cookiesFrom(login.headers['set-cookie']);
    return await run(app, cookies, test);
  } finally {
    await app.close();
  }
}

function cookiesFrom(raw: unknown): string {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  return list.map((cookie) => cookie.split(';')[0]).join('; ');
}

describe('app routes', () => {
  it('lists apps with a viewer, without letting them act', async () => {
    await withApps('viewer', async (app, cookies) => {
      const list = await app.inject({
        url: `/api/v1/hosts/local/apps`,
        headers: { cookie: cookies },
      });
      expect(list.statusCode).toBe(200);
      expect(list.json()[0]).toMatchObject({ name: 'm2web', state: 'running' });

      const start = await app.inject({
        method: 'POST',
        url: `/api/v1/apps/${container.id}/start`,
        headers: { cookie: cookies, 'x-hearth-csrf': '1' },
      });
      expect(start.statusCode).toBe(403);
    });
  });

  it('starts an app for an operator and records the action', async () => {
    await withApps('operator', async (app, cookies, test) => {
      const stop = await app.inject({
        method: 'POST',
        url: `/api/v1/apps/${container.id}/stop`,
        payload: { timeoutSeconds: 5 },
        headers: { cookie: cookies, 'x-hearth-csrf': '1' },
      });
      expect(stop.statusCode).toBe(200);
      expect(stop.json()).toEqual({ id: container.id, state: 'exited', health: 'healthy' });

      const start = await app.inject({
        method: 'POST',
        url: `/api/v1/apps/${container.id}/start`,
        headers: { cookie: cookies, 'x-hearth-csrf': '1' },
      });
      expect(start.statusCode).toBe(200);

      expect(
        test.ctx.db
          .select()
          .from(auditLog)
          .all()
          .map((row) => row.action),
      ).toEqual(['app.stop', 'app.start']);
    });
  });

  it('requires the CSRF header for a mutation', async () => {
    await withApps('operator', async (app, cookies) => {
      const stop = await app.inject({
        method: 'POST',
        url: `/api/v1/apps/${container.id}/stop`,
        headers: { cookie: cookies },
      });
      expect(stop.statusCode).toBe(403);
      // Every reply carries the hardening headers.
      expect(stop.headers['x-content-type-options']).toBe('nosniff');
      expect(String(stop.headers['content-security-policy'])).toContain("default-src 'self'");

      // A browser request from another site is refused even with the header.
      const crossSite = await app.inject({
        method: 'POST',
        url: `/api/v1/apps/${container.id}/stop`,
        headers: {
          cookie: cookies,
          'x-hearth-csrf': '1',
          'sec-fetch-site': 'cross-site',
        },
      });
      expect(crossSite.statusCode).toBe(403);
    });
  });

  it('returns the app detail with redacted env', async () => {
    await withApps('viewer', async (app, cookies) => {
      const detail = await app.inject({
        url: `/api/v1/apps/${container.id}`,
        headers: { cookie: cookies },
      });
      expect(detail.statusCode).toBe(200);
      expect(JSON.stringify(detail.json())).not.toContain('hunter2');
      expect(detail.json().env[0]).toEqual({
        key: 'DB_PASSWORD',
        value: '••••',
        redacted: true,
      });
    });
  });

  it('returns both log streams as lines and refuses follow on the plain route', async () => {
    await withApps('viewer', async (app, cookies) => {
      const logs = await app.inject({
        url: `/api/v1/apps/${container.id}/logs?tail=10`,
        headers: { cookie: cookies },
      });
      expect(logs.json().lines).toEqual([
        { stream: 'stdout', text: 'out' },
        { stream: 'stderr', text: 'err' },
      ]);

      const follow = await app.inject({
        url: `/api/v1/apps/${container.id}/logs?follow=1`,
        headers: { cookie: cookies },
      });
      expect(follow.statusCode).toBe(400);
      expect(follow.json().error.code).toBe('USE_STREAM');
    });
  });

  it('answers for an app that is not there with APP_NOT_FOUND', async () => {
    await withApps('viewer', async (app, cookies) => {
      const detail = await app.inject({
        url: '/api/v1/apps/gone',
        headers: { cookie: cookies },
      });
      expect(detail.statusCode).toBe(404);
      expect(detail.json().error.code).toBe('APP_NOT_FOUND');
    });
  });

  it('reports stats with a five-minute step', async () => {
    await withApps('viewer', async (app, cookies) => {
      const stats = await app.inject({
        url: `/api/v1/apps/${container.id}/stats?range=1h`,
        headers: { cookie: cookies },
      });
      expect(stats.statusCode).toBe(200);
      expect(stats.json()).toMatchObject({ range: '1h', step: 300 });
      expect(stats.json().current.cpuPct).toBe(4.2);
    });
  });

  it('reports an unreachable Docker instead of an empty list', async () => {
    const test = makeContext({
      agent: {
        ...fakeAgent(),
        async dockerPing() {
          return { ok: false, error: 'connect ENOENT /var/run/docker.sock' };
        },
      },
    });
    test.ctx.db
      .insert(users)
      .values({
        id: newId(),
        email: 'admin@home.lan',
        name: 'admin',
        passwordHash: await hashPassword(PASSWORD),
        role: 'admin',
        createdAt: Date.now(),
      })
      .run();
    const app = await buildServer(test.ctx, { logger: false });

    try {
      const login = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'admin@home.lan', password: PASSWORD },
        remoteAddress: '192.0.2.30',
      });
      const cookies = cookiesFrom(login.headers['set-cookie']);
      const list = await app.inject({
        url: '/api/v1/hosts/local/apps',
        headers: { cookie: cookies },
      });

      expect(list.statusCode).toBe(502);
      expect(list.json().error.code).toBe('DOCKER_UNREACHABLE');
    } finally {
      await app.close();
    }
  });

  it('treats a daemon 304 as success instead of a conflict to retry', async () => {
    const agent = fakeAgent();
    agent.startApp = async () => {
      throw Object.assign(new Error('Container already started'), { statusCode: 304 });
    };
    const test = makeContext({ agent });
    test.ctx.db
      .insert(users)
      .values({
        id: newId(),
        email: 'admin@home.lan',
        name: 'admin',
        passwordHash: await hashPassword(PASSWORD),
        role: 'admin',
        createdAt: Date.now(),
      })
      .run();
    await test.ctx.apps.sync();
    await test.ctx.apps.act(container.id, 'stop');
    const app = await buildServer(test.ctx, { logger: false });

    try {
      const login = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'admin@home.lan', password: PASSWORD },
        remoteAddress: '192.0.2.30',
      });
      const cookies = cookiesFrom(login.headers['set-cookie']);
      const started = await app.inject({
        method: 'POST',
        url: `/api/v1/apps/${container.id}/start`,
        headers: { cookie: cookies, 'x-hearth-csrf': '1' },
      });

      expect(started.statusCode).toBe(200);
      const audit = test.ctx.db.select().from(auditLog).all();
      expect(audit.some((row) => row.action === 'app.start')).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('refuses a removal while the container is running', async () => {
    await withApps('admin', async (app, cookies) => {
      const removed = await app.inject({
        method: 'DELETE',
        url: `/api/v1/apps/${container.id}`,
        payload: { force: false },
        headers: { cookie: cookies, 'x-hearth-csrf': '1' },
      });
      expect(removed.statusCode).toBe(409);
      expect(removed.json().error.code).toBe('APP_ALREADY_RUNNING');
    });
  });
});

describe('the log socket', () => {
  it('streams lines after ready and closes cleanly', async () => {
    const test = makeContext({ agent: fakeAgent() });
    test.ctx.db
      .insert(users)
      .values({
        id: newId(),
        email: 'admin@home.lan',
        name: 'admin',
        passwordHash: await hashPassword(PASSWORD),
        role: 'admin',
        createdAt: Date.now(),
      })
      .run();
    await test.ctx.apps.sync();
    const app = await buildServer(test.ctx, { logger: false });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    try {
      const login = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'admin@home.lan', password: PASSWORD },
        remoteAddress: '192.0.2.30',
      });
      const cookies = cookiesFrom(login.headers['set-cookie']);
      const url = `ws://127.0.0.1:${port}/api/v1/ws/stream?kind=logs&hostId=local&appId=${container.id}&tail=10`;

      const frames = await collectSocket(url, cookies, `http://127.0.0.1:${port}`);

      expect(frames.text[0]?.t).toBe('ready');
      expect(frames.text.some((frame) => frame.t === 'exit')).toBe(true);
      expect(frames.binary[0]?.channelId).toBe(1);
      expect(Buffer.from(frames.binary[0]?.data ?? []).toString()).toBe('live line');
    } finally {
      await app.close();
    }
  });

  it('survives a long failure message and still answers', async () => {
    const agent = fakeAgent();
    agent.followAppLogs = async () => {
      throw new Error('x'.repeat(500));
    };
    const test = makeContext({ agent });
    test.ctx.db
      .insert(users)
      .values({
        id: newId(),
        email: 'admin@home.lan',
        name: 'admin',
        passwordHash: await hashPassword(PASSWORD),
        role: 'admin',
        createdAt: Date.now(),
      })
      .run();
    await test.ctx.apps.sync();
    const app = await buildServer(test.ctx, { logger: false });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    try {
      const login = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'admin@home.lan', password: PASSWORD },
        remoteAddress: '192.0.2.30',
      });
      const cookies = cookiesFrom(login.headers['set-cookie']);
      const url = `ws://127.0.0.1:${port}/api/v1/ws/stream?kind=logs&hostId=local&appId=${container.id}`;

      const code = await new Promise<number>((resolve, reject) => {
        const socket = new WebSocket(url, {
          headers: { cookie: cookies, origin: `http://127.0.0.1:${port}` },
        });
        socket.on('close', (value) => resolve(value));
        socket.on('error', reject);
      });
      expect(code).toBe(1011);

      const health = await app.inject({ url: '/api/v1/health' });
      expect(health.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('ws_origin_must_match_host', async () => {
    const test = makeContext({ agent: fakeAgent() });
    test.ctx.db
      .insert(users)
      .values({
        id: newId(),
        email: 'admin@home.lan',
        name: 'admin',
        passwordHash: await hashPassword(PASSWORD),
        role: 'admin',
        createdAt: Date.now(),
      })
      .run();
    const app = await buildServer(test.ctx, { logger: false });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    try {
      const login = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'admin@home.lan', password: PASSWORD },
        remoteAddress: '192.0.2.30',
      });
      const cookies = cookiesFrom(login.headers['set-cookie']);
      const url = `ws://127.0.0.1:${port}/api/v1/ws/stream?kind=logs&hostId=local&appId=x`;

      const code = await new Promise<number>((resolve, reject) => {
        const socket = new WebSocket(url, {
          headers: { cookie: cookies, origin: 'http://evil.test' },
        });
        socket.on('close', (value) => resolve(value));
        socket.on('error', reject);
      });
      expect(code).toBe(4403);
    } finally {
      await app.close();
    }
  });
});

async function collectSocket(
  url: string,
  cookies: string,
  origin: string,
): Promise<{
  text: { t?: string; d?: string }[];
  binary: { channelId: number; data: Uint8Array }[];
}> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers: { cookie: cookies, origin } });
    const text: { t?: string; d?: string }[] = [];
    const binary: { channelId: number; data: Uint8Array }[] = [];
    socket.on('message', (data: Buffer, isBinary: boolean) => {
      if (isBinary) {
        binary.push(decodeStreamFrame(new Uint8Array(data)));
      } else {
        text.push(JSON.parse(data.toString()) as { t?: string });
      }
    });
    socket.on('close', () => resolve({ text, binary }));
    socket.on('error', reject);
  });
}
