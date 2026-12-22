import { describe, expect, it } from 'vitest';

import { openDatabase } from '../src/db/index.js';
import { LOCAL_HOST_ID, ensureLocalHost } from '../src/services/host-service.js';
import {
  RANGE_STEPS,
  createMetricsService,
  querySeries,
  storeSample,
} from '../src/services/metrics-service.js';
import { makeSample } from './helpers.js';

/** Aligned to 10 s, 60 s and 300 s, so bucket edges are predictable. */
const BASE = 1_699_999_800_000;
const NOW = BASE + 600_000;

function freshDb() {
  const { db } = openDatabase(':memory:');
  ensureLocalHost(db, null);
  return db;
}

describe('metric history', () => {
  it('buckets by the step in seconds, not in milliseconds', () => {
    const db = freshDb();
    // Two samples one second apart share a ten-second bucket. Bucketing on the
    // raw millisecond value would give each sample its own bucket.
    storeSample(db, LOCAL_HOST_ID, makeSample(BASE));
    storeSample(db, LOCAL_HOST_ID, makeSample(BASE + 1000));

    const series = querySeries(db, LOCAL_HOST_ID, '1h', NOW);

    expect(series.points).toHaveLength(1);
    expect(series.points[0]?.ts).toBe(BASE);
  });

  it('keeps the biggest reading in a bucket so a spike is not averaged away', () => {
    const db = freshDb();
    storeSample(db, LOCAL_HOST_ID, makeSample(BASE, { cpu: { pct: 10, cores: 4 } }));
    storeSample(db, LOCAL_HOST_ID, makeSample(BASE + 1000, { cpu: { pct: 90, cores: 4 } }));
    storeSample(db, LOCAL_HOST_ID, makeSample(BASE + 2000, { cpu: { pct: 20, cores: 4 } }));

    const series = querySeries(db, LOCAL_HOST_ID, '1h', NOW);

    expect(series.step).toBe(RANGE_STEPS['1h']);
    expect(series.points).toHaveLength(1);
    expect(series.points[0]?.cpuPct).toBe(90);
  });

  it('uses the range step to shrink a week of samples', () => {
    const db = freshDb();
    // With the 5-minute step, two samples four minutes apart are one point.
    storeSample(db, LOCAL_HOST_ID, makeSample(BASE));
    storeSample(db, LOCAL_HOST_ID, makeSample(BASE + 240_000));

    const series = querySeries(db, LOCAL_HOST_ID, '7d', NOW);

    expect(series.step).toBe(300);
    expect(series.points).toHaveLength(1);
  });

  it('does not invent a zero for a reading that was missing', () => {
    const db = freshDb();
    storeSample(db, LOCAL_HOST_ID, makeSample(BASE));

    const point = querySeries(db, LOCAL_HOST_ID, '1h', NOW).points[0];

    expect(point?.swapUsed).toBeNull();
    expect(point?.swapTotal).toBeNull();
    expect(point?.tempC).toBeNull();
    expect(point?.memPct).toBe(38.1);
  });

  it('takes the last disk reading of each bucket', () => {
    const db = freshDb();
    const diskA = [
      { mount: '/a', fs: 'ext4', total: 10, used: 5, pct: 50, readBps: 0, writeBps: 0 },
    ];
    const diskB = [
      { mount: '/b', fs: 'ext4', total: 10, used: 5, pct: 50, readBps: 0, writeBps: 0 },
    ];
    storeSample(db, LOCAL_HOST_ID, makeSample(BASE, { disk: diskA }));
    storeSample(db, LOCAL_HOST_ID, makeSample(BASE + 1000, { disk: diskB }));
    storeSample(db, LOCAL_HOST_ID, makeSample(BASE + 10_000, { disk: diskA }));

    const series = querySeries(db, LOCAL_HOST_ID, '1h', NOW);

    expect(series.points.map((point) => point.ts)).toEqual([BASE, BASE + 10_000]);
    expect(series.points[0]?.disk[0]?.mount).toBe('/b');
    expect(series.points[1]?.disk[0]?.mount).toBe('/a');
  });

  it('returns an empty series rather than an error when there is no history', () => {
    const db = freshDb();
    expect(querySeries(db, LOCAL_HOST_ID, '7d')).toEqual({ range: '7d', step: 300, points: [] });
  });

  it('remembers the live sample and reports staleness', () => {
    const db = freshDb();
    const metrics = createMetricsService(db);
    const sample = makeSample(BASE);

    metrics.record(LOCAL_HOST_ID, sample);

    expect(metrics.latest(LOCAL_HOST_ID)).toEqual(sample);
    expect(metrics.isStale(LOCAL_HOST_ID, BASE + 29_000)).toBe(false);
    expect(metrics.isStale(LOCAL_HOST_ID, BASE + 31_000)).toBe(true);
    expect(metrics.isStale('somewhere-else')).toBe(true);
  });
});
