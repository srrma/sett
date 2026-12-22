import { describe, expect, it } from 'vitest';

import type { AgentHandshake } from '../src/rpc.js';
import {
  RPC_ERROR_CODES,
  agentHandshakeSchema,
  hostInfoSchema,
  rpcMessageSchema,
  rpcNotificationSchema,
  rpcRequestSchema,
  rpcResponseSchema,
  rpcSuccessSchema,
} from '../src/rpc.js';
import { expectRoundTrip } from './support.js';

const host = {
  os: 'Debian GNU/Linux 12',
  kernel: '6.1.0-28-amd64',
  arch: 'x64',
  cpuModel: 'Intel(R) Core(TM) i5-8500',
  cores: 6,
  memTotal: 16_000_000_000,
  dockerVersion: '27.3.1',
  composeVersion: '2.29.7',
  hostname: 'homelab',
};

const handshakeFrames: AgentHandshake[] = [
  { type: 'challenge', nonce: 'bm9uY2U=', hubKey: 'aHViLWtleQ==' },
  { type: 'auth', nonce: 'bm9uY2U=', signature: 'c2ln', host },
  { type: 'ready', hostId: 'h1', protocol: 1, serverTime: 1_765_000_000_000, hostToken: 'tok' },
];

describe('agent JSON-RPC envelope', () => {
  it('round-trips a request', () => {
    expectRoundTrip(rpcRequestSchema, {
      jsonrpc: '2.0',
      id: 1,
      method: 'apps.start',
      params: { id: 'c9' },
    });
  });

  it('round-trips a notification, which has no id', () => {
    expectRoundTrip(rpcNotificationSchema, {
      jsonrpc: '2.0',
      method: 'host.stats',
      params: { sample },
    });
  });

  it('round-trips a success response', () => {
    expectRoundTrip(rpcSuccessSchema, { jsonrpc: '2.0', id: 'req-7', result: { ok: true } });
  });

  it('round-trips an error response using a documented code', () => {
    expectRoundTrip(rpcResponseSchema, {
      jsonrpc: '2.0',
      id: 3,
      error: { code: RPC_ERROR_CODES.FORBIDDEN, message: 'outside the allowed folder' },
    });
  });

  it('accepts every message kind through the union', () => {
    const messages = [
      { jsonrpc: '2.0', id: 1, method: 'docker.ping' },
      { jsonrpc: '2.0', method: 'host.stats', params: {} },
      { jsonrpc: '2.0', id: 1, result: null },
      { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'unparseable' } },
    ];
    for (const message of messages) {
      expect(rpcMessageSchema.parse(message)).toEqual(message);
    }
  });

  it('keeps the documented error codes stable', () => {
    expect(RPC_ERROR_CODES).toEqual({
      PARSE_ERROR: -32700,
      INVALID_REQUEST: -32600,
      METHOD_NOT_FOUND: -32601,
      INVALID_PARAMS: -32602,
      UPSTREAM_FAILURE: -32000,
      FORBIDDEN: -32001,
      NOT_FOUND: -32002,
      CONFLICT: -32003,
      INSUFFICIENT_DISK: -32004,
    });
  });
});

const sample = {
  ts: 1,
  cpu: { pct: 0, cores: 1 },
  mem: { used: 1, total: 1, available: 0, pct: 100 },
  swap: null,
  disk: [],
  net: { rxBps: 0, txBps: 0, interfaces: [] },
  uptimeSec: 1,
  unavailable: ['swap'],
};

describe('agent handshake', () => {
  it('round-trips every handshake frame', () => {
    for (const frame of handshakeFrames) {
      expectRoundTrip(agentHandshakeSchema, frame);
    }
  });

  it('round-trips the host information an agent reports', () => {
    expectRoundTrip(hostInfoSchema, host);
  });

  it('rejects a handshake with an unknown type', () => {
    expect(() => agentHandshakeSchema.parse({ type: 'hello' })).toThrow();
  });
});
