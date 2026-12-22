import { describe, expect, it } from 'vitest';

import { metricSampleSchema } from '../src/metrics.js';
import { expectRoundTrip } from './support.js';

const fullSample = {
  ts: 1_765_000_000_000,
  cpu: {
    pct: 34.2,
    perCore: [12.5, 44.1, 8, 72.3],
    load1: 0.8,
    load5: 0.6,
    load15: 0.5,
    cores: 4,
  },
  mem: {
    used: 6_100_000_000,
    total: 16_000_000_000,
    available: 9_800_000_000,
    cached: 3_000_000_000,
    pct: 38.1,
  },
  swap: { used: 0, total: 2_000_000_000, pct: 0 },
  disk: [
    {
      mount: '/',
      fs: 'ext4',
      total: 500_000_000_000,
      used: 305_000_000_000,
      pct: 61,
      readBps: 1024,
      writeBps: 4096,
      rotational: false,
    },
  ],
  net: {
    rxBps: 12_345,
    txBps: 6_789,
    interfaces: [{ name: 'eth0', rxBps: 12_345, txBps: 6_789, up: true, virtual: false }],
  },
  uptimeSec: 1_036_800,
  tempC: 47.5,
  containers: [
    {
      id: '3f2a',
      name: 'nginx',
      cpuPct: 1.2,
      memUsed: 30_000_000,
      memLimit: 0,
      netRxBps: 100,
      netTxBps: 200,
    },
  ],
  unavailable: [],
};

describe('MetricSample', () => {
  it('round-trips a full sample', () => {
    expectRoundTrip(metricSampleSchema, fullSample);
  });

  it('round-trips a minimal sample from a machine with no swap and no sensor', () => {
    const minimal = {
      ts: 1_765_000_000_000,
      cpu: { pct: 0, cores: 1 },
      mem: { used: 1, total: 2, available: 1, pct: 50 },
      swap: null,
      disk: [],
      net: { rxBps: 0, txBps: 0, interfaces: [] },
      uptimeSec: 5,
      tempC: null,
      unavailable: ['swap', 'tempC'],
    };
    expectRoundTrip(metricSampleSchema, minimal);
  });

  it('accepts an omitted temperature as "cannot measure"', () => {
    const { tempC, ...withoutTemp } = fullSample;
    void tempC;
    expect(metricSampleSchema.parse(withoutTemp).tempC).toBeUndefined();
  });

  it('rejects a swap value that is listed as unavailable', () => {
    const sample = { ...fullSample, unavailable: ['swap'] };
    expect(() => metricSampleSchema.parse(sample)).toThrow(/swap/);
  });

  it('rejects a temperature that is listed as unavailable but present', () => {
    const sample = { ...fullSample, unavailable: ['tempC'] };
    expect(() => metricSampleSchema.parse(sample)).toThrow(/tempC/);
  });

  it('rejects a percentage outside 0..100', () => {
    const sample = { ...fullSample, cpu: { ...fullSample.cpu, pct: 101 } };
    expect(() => metricSampleSchema.parse(sample)).toThrow();
  });
});
