import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';

import { decodeStreamFrame, encodeStreamFrame } from '@hearth/shared';
import { createEphemeralHubKey } from '../../core/src/security/agent-keys.js';
import { pinHubKey } from '../src/keys.js';
import { createAgentLink } from '../src/link.js';
import { createChannelMux, createRpcDispatcher, reconnectDelay, RpcFailure } from '../src/rpc.js';

describe('agent channel mux', () => {
  it('channel_ids_do_not_collide_under_100_concurrent', () => {
    const sent: Uint8Array[] = [];
    const received = new Map<number, string[]>();
    const mux = createChannelMux({
      sendBinary: (frame) => sent.push(frame),
      sendText: () => undefined,
    });
    const channels = Array.from({ length: 100 }, () => {
      const channel = mux.open({
        onInput(data) {
          const list = received.get(channel.id) ?? [];
          list.push(data.toString('utf8'));
          received.set(channel.id, list);
        },
      });
      return channel;
    });
    const ids = channels.map((channel) => channel.id);
    expect(new Set(ids).size).toBe(100);
    expect(mux.activeCount()).toBe(100);

    for (const channel of channels) channel.sendData(Buffer.from(`data-${channel.id}`));

    for (const frame of sent) {
      const decoded = decodeStreamFrame(frame);
      mux.handleBinary(frame);
      expect(received.get(decoded.channelId)).toEqual([`data-${decoded.channelId}`]);
    }
    expect(received.size).toBe(100);

    channels[0]?.close();
    const replacement = mux.open();
    expect(ids).not.toContain(replacement.id);
    expect(mux.activeCount()).toBe(100);
  });

  it('backpressure_drops_whole_frames', () => {
    let buffered = 0;
    const binary: Uint8Array[] = [];
    const text: unknown[] = [];
    let drops = 0;
    const mux = createChannelMux({
      sendBinary: (frame) => binary.push(frame),
      sendText: (frame) => text.push(frame),
      bufferedAmount: () => buffered,
      maxBuffered: 10,
      onDrop: () => {
        drops += 1;
      },
    });
    const channel = mux.open();
    channel.sendData(Buffer.from('ok'));

    buffered = 20;
    channel.sendData(Buffer.from('dropped-one'));
    channel.sendData(Buffer.from('dropped-two'));
    expect(drops).toBe(1);
    expect(text).toEqual([{ t: 'info', channel: channel.id, d: 'Skipped output to keep up.' }]);
    expect(binary).toHaveLength(1);

    buffered = 0;
    channel.sendData(Buffer.from('whole'));
    expect(binary).toHaveLength(2);
    const last = decodeStreamFrame(binary[1]!);
    expect(Buffer.from(last.data).toString('utf8')).toBe('whole');
    expect(last.data.length).toBe(5);
  });
});

describe('agent JSON-RPC dispatcher', () => {
  it('rpc_timeout_returns_32000_not_a_hang', async () => {
    const sent: unknown[] = [];
    let aborted = false;
    const dispatcher = createRpcDispatcher({
      timeoutMs: 25,
      handlers: {
        slow(_params, context) {
          context.signal.addEventListener('abort', () => {
            aborted = true;
          });
          return new Promise(() => undefined);
        },
      },
      sendText: (text) => sent.push(JSON.parse(text) as unknown),
    });
    dispatcher.handleMessage(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'slow', params: {} }));
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      jsonrpc: '2.0',
      id: 7,
      error: { code: -32000 },
    });
    expect(aborted).toBe(true);
    dispatcher.close();
  });

  it('caps concurrency at 8 and queues the rest', async () => {
    const sent: unknown[] = [];
    let active = 0;
    let peak = 0;
    const pending: (() => void)[] = [];
    const dispatcher = createRpcDispatcher({
      concurrency: 8,
      timeoutMs: 500,
      handlers: {
        work() {
          active += 1;
          peak = Math.max(peak, active);
          return new Promise((resolve) => {
            pending.push(() => {
              active -= 1;
              resolve({ ok: true });
            });
          });
        },
      },
      sendText: (text) => sent.push(JSON.parse(text) as unknown),
    });
    for (let id = 1; id <= 12; id += 1) {
      dispatcher.handleMessage(JSON.stringify({ jsonrpc: '2.0', id, method: 'work' }));
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(active).toBe(8);
    expect(dispatcher.inFlight()).toBe(8);
    while (pending.length > 0) {
      pending.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(peak).toBe(8);
    expect(sent).toHaveLength(12);
    dispatcher.close();
  });

  it('cancels an in-flight request by id', async () => {
    const sent: unknown[] = [];
    let signalAborted = false;
    let finish: () => void = () => undefined;
    const dispatcher = createRpcDispatcher({
      timeoutMs: 500,
      handlers: {
        wait(_params, context) {
          context.signal.addEventListener('abort', () => {
            signalAborted = true;
          });
          return new Promise((_resolve, reject) => {
            finish = () => reject(new RpcFailure(-32000, 'late'));
          });
        },
      },
      sendText: (text) => sent.push(JSON.parse(text) as unknown),
    });
    dispatcher.handleMessage(JSON.stringify({ jsonrpc: '2.0', id: 'a', method: 'wait' }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    dispatcher.handleMessage(
      JSON.stringify({ jsonrpc: '2.0', method: '$/cancel', params: { id: 'a' } }),
    );
    expect(signalAborted).toBe(true);
    finish();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(sent).toHaveLength(0);
    dispatcher.close();
  });

  it('returns method not found and accepts binary channel frames', () => {
    const sent: unknown[] = [];
    const input: string[] = [];
    const dispatcher = createRpcDispatcher({
      handlers: {},
      sendText: (text) => sent.push(JSON.parse(text) as unknown),
    });
    const channel = dispatcher.channels.open({
      onInput(data) {
        input.push(data.toString('utf8'));
      },
    });
    dispatcher.handleMessage(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'nope' }));
    expect(sent[0]).toMatchObject({ id: 1, error: { code: -32601 } });
    dispatcher.handleMessage(encodeStreamFrame(channel.id, Buffer.from('hi')));
    expect(input).toEqual(['hi']);
    dispatcher.close();
  });

  it('backs off from one second up to one minute with jitter', () => {
    expect(reconnectDelay(0, () => 0)).toBe(500);
    expect(reconnectDelay(0, () => 1)).toBe(1000);
    expect(reconnectDelay(20, () => 1)).toBe(60_000);
    expect(reconnectDelay(20, () => 0)).toBe(30_000);
  });
});

describe('agent link identity', () => {
  let server: WebSocketServer | null = null;
  let dir: string | null = null;

  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it('agent_rejects_changed_hub_key', async () => {
    const dirPath = mkdtempSync(join(tmpdir(), 'hearth-agent-link-'));
    dir = dirPath;
    const pinned = createEphemeralHubKey();
    const changed = createEphemeralHubKey();
    pinHubKey(join(dirPath, 'agent', 'hub.pub'), pinned.publicKeySsh);

    let connections = 0;
    server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => server!.once('listening', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no address');
    let closed = false;
    server.on('connection', (socket) => {
      connections += 1;
      socket.on('close', () => {
        closed = true;
      });
      socket.send(
        JSON.stringify({ type: 'challenge', nonce: 'n'.repeat(32), hubKey: changed.publicKeySsh }),
      );
    });

    const link = createAgentLink({
      hub: `http://127.0.0.1:${address.port}`,
      token: 't',
      dataDir: dirPath,
      runtime: () => {
        throw new Error('runtime must not start before the hub key is trusted');
      },
      log: () => undefined,
    });
    link.start();
    await expect(link.waitForReady(400)).rejects.toThrow(/changed/i);
    // Give a scheduled reconnect a chance; a changed key is not retried.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(closed).toBe(true);
    expect(link.state()).toBe('unauthorized');
    expect(connections).toBe(1);
    link.stop();
  });

  it('backs off after the stored-token retry also fails', async () => {
    const dirPath = mkdtempSync(join(tmpdir(), 'hearth-agent-link-'));
    dir = dirPath;
    mkdirSync(join(dirPath, 'agent'), { recursive: true });
    writeFileSync(join(dirPath, 'agent', 'host.token'), 'stored-token\n');

    // The first upgrade is refused with 401, as if the pairing token was stale;
    // after that the hub is unreachable, so every retry fails fast.
    const http = createServer((_request, response) => {
      response.writeHead(401).end();
    });
    let served = 0;
    http.on('upgrade', (_request, socket) => {
      served += 1;
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      if (served === 1) http.close();
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', () => resolve()));
    const address = http.address();
    if (!address || typeof address === 'string') throw new Error('no address');

    let attempts = 0;
    const link = createAgentLink({
      hub: `http://127.0.0.1:${address.port}`,
      token: 'pairing-token',
      dataDir: dirPath,
      runtime: () => {
        throw new Error('runtime must not start without a ready frame');
      },
      log: () => undefined,
      webSocketFactory: (url, options) => {
        attempts += 1;
        return new WebSocket(url, { headers: options.headers });
      },
    });
    try {
      link.start();
      // First attempt, then the one immediate retry with the stored token.
      for (let i = 0; i < 100 && attempts < 2; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(attempts).toBe(2);
      // The retry failed too: the next attempt must wait out the backoff
      // (at least 500 ms) instead of reconnecting in a tight loop.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(attempts).toBe(2);
    } finally {
      link.stop();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    }
  });
});
