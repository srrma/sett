import { describe, expect, it } from 'vitest';

import type { WsEvent } from '../src/ws.js';
import { wsClientFrameSchema, wsEventSchema } from '../src/ws.js';
import { expectRoundTrip } from './support.js';

const sample = {
  ts: 1_765_000_000_000,
  cpu: { pct: 12, cores: 2 },
  mem: { used: 1, total: 2, available: 1, pct: 50 },
  swap: null,
  disk: [],
  net: { rxBps: 0, txBps: 0, interfaces: [] },
  uptimeSec: 100,
  unavailable: ['swap'],
};

const events: WsEvent[] = [
  { type: 'hello', seq: 1, serverTime: 1_765_000_000_000 },
  { type: 'host.status', seq: 2, hostId: 'h1', status: 'offline', lastSeen: 1_765_000_000_000 },
  { type: 'host.metrics', seq: 3, hostId: 'h1', sample },
  { type: 'app.state', seq: 4, hostId: 'h1', appId: 'c9', state: 'running', health: 'healthy' },
  { type: 'stack.state', seq: 5, stackId: 's1', running: 3, total: 4 },
  { type: 'game.state', seq: 6, gameId: 'g1', state: 'running', players: 2 },
  { type: 'alert', seq: 7, ruleId: 'r1', active: true, message: 'CPU above 90% for 5 min' },
  { type: 'job', seq: 8, jobId: 'j1', state: 'running', progress: 0.4 },
  {
    type: 'notice',
    seq: 9,
    level: 'warn',
    code: 'DOCKER_UNREACHABLE',
    message: 'Docker is not answering',
  },
];

describe('browser event frames', () => {
  it('round-trips every event frame', () => {
    for (const event of events) {
      expectRoundTrip(wsEventSchema, event);
    }
  });

  it('rejects an unknown event type', () => {
    expect(() => wsEventSchema.parse({ type: 'host.exploded', seq: 1 })).toThrow();
  });

  it('round-trips a subscribe request', () => {
    expectRoundTrip(wsClientFrameSchema, { type: 'subscribe', topics: ['hostmetrics'] });
  });
});
