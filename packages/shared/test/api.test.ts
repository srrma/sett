import { describe, expect, it } from 'vitest';

import {
  authMeSchema,
  authResultSchema,
  healthSchema,
  hostDetailSchema,
  hostNowSchema,
  hostSummarySchema,
  metricSeriesSchema,
  setupStatusSchema,
  versionResponseSchema,
} from '../src/api.js';
import { expectRoundTrip } from './support.js';

const sample = {
  ts: 1_765_000_000_000,
  cpu: { pct: 34.2, cores: 4 },
  mem: { used: 6_100_000_000, total: 16_000_000_000, available: 9_800_000_000, pct: 38.1 },
  swap: null,
  disk: [],
  net: { rxBps: 0, txBps: 0, interfaces: [] },
  uptimeSec: 103_680,
  tempC: null,
  unavailable: ['swap', 'tempC'],
};

describe('REST response shapes', () => {
  it('round-trips a host summary with metrics', () => {
    expectRoundTrip(hostSummarySchema, {
      id: 'local',
      name: 'this-machine',
      kind: 'local',
      status: 'online',
      lastSeenAt: 1_765_000_000_000,
      metrics: {
        cpuPct: 34.2,
        memUsed: 6_100_000_000,
        memTotal: 16_000_000_000,
        memPct: 38.1,
        diskPct: 61,
        uptimeSec: 103_680,
        unavailable: ['tempC'],
      },
    });
  });

  it('round-trips a host summary before the first sample', () => {
    expectRoundTrip(hostSummarySchema, {
      id: 'local',
      name: 'this-machine',
      kind: 'local',
      status: 'unknown',
      lastSeenAt: null,
      metrics: null,
    });
  });

  it('round-trips a host detail', () => {
    expectRoundTrip(hostDetailSchema, {
      id: 'local',
      name: 'this-machine',
      kind: 'local',
      status: 'online',
      osName: 'Debian GNU/Linux',
      osVersion: '12',
      kernel: '6.1.0-28-amd64',
      arch: 'x64',
      cpuModel: 'Intel(R) Core(TM) i5-8500',
      cpuCores: 6,
      memTotal: 16_000_000_000,
      dockerVersion: '27.3.1',
      composeVersion: '2.29.7',
      labels: { room: 'office' },
      maintenance: false,
      lastSeenAt: 1_765_000_000_000,
    });
  });

  it('round-trips a metrics series', () => {
    expectRoundTrip(metricSeriesSchema, {
      range: '1h',
      step: 10,
      points: [
        {
          ts: 1_765_000_000_000,
          cpuPct: 34.2,
          memUsed: 6_100_000_000,
          memTotal: 16_000_000_000,
          memPct: 38.1,
          swapUsed: 0,
          swapTotal: 2_000_000_000,
          netRxBps: 12_345,
          netTxBps: 6_789,
          uptimeSec: 103_680,
          tempC: 47.5,
          disk: [{ mount: '/', total: 500_000_000_000, used: 305_000_000_000, pct: 61 }],
        },
      ],
    });
  });

  it('round-trips an empty series and an empty metric point', () => {
    expectRoundTrip(metricSeriesSchema, { range: '30d', step: 1800, points: [] });
    expectRoundTrip(metricSeriesSchema, {
      range: '24h',
      step: 60,
      points: [
        {
          ts: 1,
          cpuPct: null,
          memUsed: null,
          memTotal: null,
          memPct: null,
          swapUsed: null,
          swapTotal: null,
          netRxBps: null,
          netTxBps: null,
          uptimeSec: null,
          tempC: null,
          disk: [],
        },
      ],
    });
  });

  it('round-trips the latest sample, present and absent', () => {
    expectRoundTrip(hostNowSchema, {
      hostId: 'local',
      status: 'online',
      lastSeenAt: 1_765_000_000_000,
      stale: false,
      sample,
    });
    expectRoundTrip(hostNowSchema, {
      hostId: 'local',
      status: 'unknown',
      lastSeenAt: null,
      stale: true,
      sample: null,
    });
  });

  it('round-trips setup, auth and version shapes', () => {
    expectRoundTrip(setupStatusSchema, { needsAdmin: true, version: '0.1.0' });
    expectRoundTrip(authResultSchema, {
      user: { id: 'u1', email: 'a@home.lan', name: 'Alex', role: 'admin' },
    });
    expectRoundTrip(authMeSchema, {
      user: { id: 'u1', email: 'a@home.lan', name: 'Alex', role: 'admin' },
      permissions: { canOperate: true, canAdmin: true },
    });
    expectRoundTrip(versionResponseSchema, { core: '0.1.0', agentProtocol: 1, web: '0.1.0' });
  });

  it('round-trips health, ok and degraded', () => {
    expectRoundTrip(healthSchema, {
      status: 'ok',
      version: '0.1.0',
      checks: { db: 'ok', docker: 'unknown', agents: 'ok' },
    });
    expectRoundTrip(healthSchema, {
      status: 'degraded',
      version: '0.1.0',
      checks: { db: 'ok', docker: 'error', agents: 'degraded' },
    });
  });

  it('rejects an unknown role and an unknown host kind', () => {
    expect(() =>
      authResultSchema.parse({ user: { id: 'u1', email: 'a@b.c', name: 'A', role: 'root' } }),
    ).toThrow();
    expect(() =>
      hostSummarySchema.parse({
        id: 'h',
        name: 'h',
        kind: 'cloud',
        status: 'online',
        lastSeenAt: null,
        metrics: null,
      }),
    ).toThrow();
  });
});
