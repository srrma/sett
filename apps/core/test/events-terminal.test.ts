import type {
  ContainerSummary,
  TerminalHandlers,
  TerminalMode,
  TerminalSession,
} from '@hearth/agent/docker';
import type { FastifyInstance } from 'fastify';
import { WebSocket } from 'ws';
import { describe, expect, it } from 'vitest';

import { decodeStreamFrame } from '@hearth/shared';
import { users } from '../src/db/schema.js';
import { buildServer } from '../src/http/server.js';
import { newId } from '../src/ids.js';
import { hashPassword } from '../src/security/passwords.js';
import type { AgentClient } from '../src/transport/types.js';
import { fakeAgent, makeContext, type TestContext } from './helpers.js';

const PASSWORD = 'another-long-password';
const CONTAINER_ID = 'c'.repeat(64);

const container: ContainerSummary = {
  id: CONTAINER_ID,
  name: 'm3demo-web-1',
  image: 'nginx:1.27-alpine',
  imageDigest: null,
  state: 'running',
  health: 'none',
  exitCode: null,
  ports: [{ privatePort: 80, publicPort: 18081, type: 'tcp' }],
  labels: { 'com.docker.compose.project': 'm3demo' },
  createdAt: 1,
  startedAt: 1,
};

type Message = {
  text?: { t?: string; d?: string; code?: string; [key: string]: unknown };
  binary?: Buffer;
};

class SocketClient {
  readonly socket: WebSocket;
  readonly messages: Message[] = [];
  private waiters: ((message: Message) => void)[] = [];
  private closedCode: number | null = null;
  private closeWaiters: ((code: number) => void)[] = [];

  constructor(url: string, headers: Record<string, string>) {
    this.socket = new WebSocket(url, { headers });
    this.socket.on('message', (data: Buffer, isBinary: boolean) => {
      const message: Message = isBinary
        ? { binary: Buffer.from(data) }
        : { text: JSON.parse(data.toString()) };
      this.deliver(message);
    });
    this.socket.on('error', () => {
      // The close event that follows carries the code tests care about.
    });
    this.socket.on('close', (code) => {
      this.closedCode = code;
      for (const resolve of this.closeWaiters) resolve(code);
      this.closeWaiters = [];
    });
  }

  private deliver(message: Message): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter(message);
    else this.messages.push(message);
  }

  next(timeoutMs = 1500): Promise<Message> {
    const queued = this.messages.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('timed out waiting for a socket frame')),
        timeoutMs,
      );
      this.waiters.push((message) => {
        clearTimeout(timer);
        resolve(message);
      });
    });
  }

  nextText(
    timeoutMs = 1500,
  ): Promise<{ t?: string; d?: string; code?: string; [key: string]: unknown }> {
    return this.next(timeoutMs).then((message) => {
      if (!message.text) throw new Error('expected a text frame');
      return message.text;
    });
  }

  async nextBinary(timeoutMs = 1500): Promise<{ channelId: number; data: Buffer }> {
    const message = await this.next(timeoutMs);
    if (!message.binary) throw new Error('expected a binary frame');
    const frame = decodeStreamFrame(new Uint8Array(message.binary));
    return { channelId: frame.channelId, data: Buffer.from(frame.data) };
  }

  closed(): Promise<number> {
    if (this.closedCode !== null) return Promise.resolve(this.closedCode);
    return new Promise((resolve) => this.closeWaiters.push(resolve));
  }

  close(): void {
    this.socket.close();
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cookiesFrom(raw: unknown): string {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  return list.map((cookie) => cookie.split(';')[0]).join('; ');
}

type WsHarness = {
  test: TestContext;
  app: FastifyInstance;
  port: number;
  origin: string;
  cookie(role: 'viewer' | 'operator' | 'admin'): Promise<string>;
  url(path: string): string;
};

async function withServer(agent: AgentClient, run: (h: WsHarness) => Promise<void>): Promise<void> {
  const test = makeContext({ agent });
  const hash = await hashPassword(PASSWORD);
  for (const role of ['viewer', 'operator', 'admin'] as const) {
    test.db
      .insert(users)
      .values({
        id: newId(),
        email: `${role}@home.lan`,
        name: role,
        passwordHash: hash,
        role,
        createdAt: Date.now(),
      })
      .run();
  }
  await test.ctx.apps.sync();
  const app = await buildServer(test.ctx, { logger: false });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  try {
    const login = async (role: 'viewer' | 'operator' | 'admin'): Promise<string> => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: `${role}@home.lan`, password: PASSWORD },
        remoteAddress: '192.0.2.50',
      });
      return cookiesFrom(response.headers['set-cookie']);
    };
    await run({
      test,
      app,
      port,
      origin: `http://127.0.0.1:${port}`,
      cookie: login,
      url: (path) => `ws://127.0.0.1:${port}${path}`,
    });
  } finally {
    await app.close();
    test.sqlite.close();
  }
}

const runningAgent = (overrides: Partial<AgentClient> = {}): AgentClient => ({
  ...fakeAgent,
  async listApps() {
    return [container];
  },
  ...overrides,
});

describe('the events socket', () => {
  it('rejects an unauthenticated socket and a cross-origin socket', async () => {
    await withServer(runningAgent(), async ({ url, origin, cookie }) => {
      const anonymous = new SocketClient(url('/api/v1/ws/events'), { origin });
      expect(await anonymous.closed()).toBe(4401);

      const cookieHeader = await cookie('admin');
      const evil = new SocketClient(url('/api/v1/ws/events'), {
        cookie: cookieHeader,
        origin: 'http://evil.test',
      });
      expect(await evil.closed()).toBe(4403);
    });
  });

  it('sends hello, streams events with a monotonic seq, and honours subscriptions', async () => {
    await withServer(runningAgent(), async ({ url, origin, cookie, test }) => {
      const header = await cookie('viewer');
      const client = new SocketClient(url('/api/v1/ws/events'), { cookie: header, origin });
      const hello = await client.nextText();
      expect(hello).toMatchObject({ type: 'hello' });
      expect(typeof hello.seq).toBe('number');
      expect(typeof hello.serverTime).toBe('number');

      client.socket.send('not json');
      test.ctx.events.publish({
        type: 'app.state',
        hostId: 'local',
        appId: CONTAINER_ID,
        state: 'running',
        health: 'healthy',
      });
      const first = await client.nextText();
      expect(first.type).toBe('app.state');
      expect(first.seq).toBeGreaterThan(hello.seq as number);

      client.socket.send(JSON.stringify({ type: 'subscribe', topics: ['hostmetrics'] }));
      await delay(30);
      test.ctx.events.publish({
        type: 'app.state',
        hostId: 'local',
        appId: CONTAINER_ID,
        state: 'running',
        health: 'healthy',
      });
      test.ctx.events.publish({
        type: 'host.metrics',
        hostId: 'local',
        sample: {
          ts: 1,
          cpu: { pct: 1, cores: 1 },
          mem: { used: 1, total: 2, available: 1, pct: 50 },
          swap: null,
          disk: [],
          net: { rxBps: 0, txBps: 0, interfaces: [] },
          uptimeSec: 1,
          tempC: null,
          unavailable: [],
        },
      });
      const metric = await client.nextText();
      expect(metric.type).toBe('host.metrics');
      expect(metric.seq).toBeGreaterThan(first.seq as number);
      client.close();
      await client.closed();
    });
  });
});

type CapturedSession = {
  mode: TerminalMode;
  session: TerminalSession;
  handlers: TerminalHandlers;
  written: string[];
  resized: [number, number][];
  closed: boolean;
};

function terminalAgent(options: { canResize?: boolean; gate?: Promise<void> } = {}) {
  const captured: CapturedSession[] = [];
  const agent = runningAgent({
    async openTerminalApp(_id, mode, handlers) {
      if (options.gate) await options.gate;
      const record: CapturedSession = {
        mode,
        handlers,
        written: [],
        resized: [],
        closed: false,
        session: {
          mode,
          tty: mode === 'exec',
          canResize: mode === 'exec' && options.canResize !== false,
          write(data) {
            record.written.push(data);
          },
          async resize(cols, rows) {
            record.resized.push([cols, rows]);
          },
          close() {
            record.closed = true;
          },
        },
      };
      captured.push(record);
      return record.session;
    },
  });
  return { agent, captured };
}

describe('the terminal socket', () => {
  it('allows only admins to open an app shell', async () => {
    const { agent } = terminalAgent();
    await withServer(agent, async ({ url, origin, cookie }) => {
      const operator = await cookie('operator');
      const socket = new SocketClient(
        url(`/api/v1/ws/stream?kind=terminal&appId=${CONTAINER_ID}&mode=exec`),
        { cookie: operator, origin },
      );
      expect(await socket.closed()).toBe(4403);
    });
  });

  it('waits for the shell to open, then bridges data, input, resize and close', async () => {
    let releaseOpen: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    const { agent, captured } = terminalAgent({ gate });
    await withServer(agent, async ({ url, origin, cookie }) => {
      const admin = await cookie('admin');
      const client = new SocketClient(
        url(`/api/v1/ws/stream?kind=terminal&appId=${CONTAINER_ID}&mode=exec`),
        { cookie: admin, origin },
      );
      await delay(30);
      expect(client.messages).toHaveLength(0);
      expect(captured).toHaveLength(0);
      releaseOpen?.();
      const ready = await client.nextText();
      expect(ready).toEqual({ t: 'ready', channel: 1, mode: 'stdin', echo: true });
      expect(captured).toHaveLength(1);
      expect(captured[0]?.mode).toBe('exec');

      captured[0]?.handlers.onData(1, Buffer.from('hello from shell'));
      const binary = await client.nextBinary();
      expect(binary.channelId).toBe(1);
      expect(binary.data.toString()).toBe('hello from shell');

      client.socket.send(JSON.stringify({ t: 'in', d: 'echo hi\n' }));
      client.socket.send(JSON.stringify({ t: 'command', d: 'ls' }));
      client.socket.send(JSON.stringify({ t: 'resize', cols: 120, rows: 32 }));
      await delay(30);
      expect(captured[0]?.written).toEqual(['echo hi\n', 'ls\n']);
      expect(captured[0]?.resized).toEqual([[120, 32]]);

      // Raw binary input on channel 0 is accepted too.
      const raw = Buffer.from('pwd\n');
      const frame = Buffer.alloc(4 + raw.length);
      frame.writeUInt32LE(0, 0);
      raw.copy(frame, 4);
      client.socket.send(frame);
      await delay(30);
      expect(captured[0]?.written).toContain('pwd\n');

      client.close();
      await delay(30);
      expect(captured[0]?.closed).toBe(true);

      // Upstream end tells the page why and closes normally.
      const second = new SocketClient(
        url(`/api/v1/ws/stream?kind=terminal&appId=${CONTAINER_ID}&mode=exec`),
        { cookie: admin, origin },
      );
      expect((await second.nextText()).t).toBe('ready');
      captured[1]?.handlers.onEnd(0, 'shell-ended');
      expect(await second.nextText()).toEqual({ t: 'exit', code: 0, reason: 'shell-ended' });
      expect(await second.closed()).toBe(1000);
      expect(captured[1]?.closed).toBe(true);

      // An upstream failure becomes a plain error and 1011, not a crash.
      const third = new SocketClient(
        url(`/api/v1/ws/stream?kind=terminal&appId=${CONTAINER_ID}&mode=exec`),
        { cookie: admin, origin },
      );
      expect((await third.nextText()).t).toBe('ready');
      captured[2]?.handlers.onError(new Error('boom'));
      const err = await third.nextText();
      expect(err).toMatchObject({ t: 'error', code: 'TERMINAL_UNAVAILABLE' });
      expect(await third.closed()).toBe(1011);
    });
  });

  it('mirrors text when asked, guards Ctrl-C and ignores resize in attach mode', async () => {
    const { agent, captured } = terminalAgent({ canResize: false });
    await withServer(agent, async ({ url, origin, cookie }) => {
      const admin = await cookie('admin');
      const client = new SocketClient(
        url(`/api/v1/ws/stream?kind=terminal&appId=${CONTAINER_ID}&mode=attach&text=1`),
        { cookie: admin, origin },
      );
      expect((await client.nextText()).t).toBe('ready');
      const fixed = await client.nextText();
      expect(fixed.t).toBe('info');
      expect(fixed.d).toContain('fixed');

      captured[0]?.handlers.onData(1, Buffer.from('console output'));
      const binary = await client.nextBinary();
      expect(binary.data.toString()).toBe('console output');
      const mirror = await client.nextText();
      expect(mirror).toEqual({ t: 'out', d: 'console output' });

      client.socket.send(JSON.stringify({ t: 'resize', cols: 100, rows: 40 }));
      client.socket.send(JSON.stringify({ t: 'in', d: 'ab\u0003cd' }));
      await delay(30);
      expect(captured[0]?.resized).toEqual([]);
      expect(captured[0]?.written).toEqual(['abcd']);
      const blocked = await client.nextText();
      expect(blocked.t).toBe('info');
      expect(blocked.d).toContain('Ctrl-C');

      client.socket.send(JSON.stringify({ t: 'in', d: 'stop\u0003', confirm: true }));
      await delay(30);
      expect(captured[0]?.written).toEqual(['abcd', 'stop\u0003']);
      expect(captured[0]?.resized).toEqual([]);
      client.close();
      await delay(30);
      expect(captured[0]?.closed).toBe(true);
    });
  });
});
