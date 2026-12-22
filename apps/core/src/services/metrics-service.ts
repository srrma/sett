import type { MetricPoint, MetricRange, MetricSample, MetricSeries } from '@hearth/shared';
import { sql } from 'drizzle-orm';

import type { AppDatabase } from '../db/index.js';
import { metricSamples } from '../db/schema.js';

/** Points per range, from the metric document: 360, 1440, 2016, 1440. */
export const RANGE_STEPS: Record<MetricRange, number> = {
  '1h': 10,
  '24h': 60,
  '7d': 300,
  '30d': 1800,
};

export const RANGE_MS: Record<MetricRange, number> = {
  '1h': 3_600_000,
  '24h': 86_400_000,
  '7d': 604_800_000,
  '30d': 2_592_000_000,
};

/** A sample older than this is shown greyed with a timestamp, not as current. */
export const STALE_AFTER_MS = 30_000;

export type MetricsService = {
  /** Keep the full sample for the dashboard, and the reduced row for history. */
  record(hostId: string, sample: MetricSample): void;
  latest(hostId: string): MetricSample | null;
  isStale(hostId: string, now?: number): boolean;
  series(hostId: string, range: MetricRange, now?: number): MetricSeries;
};

export function createMetricsService(db: AppDatabase): MetricsService {
  const latest = new Map<string, MetricSample>();

  return {
    record(hostId, sample) {
      latest.set(hostId, sample);
      storeSample(db, hostId, sample);
    },

    latest(hostId) {
      return latest.get(hostId) ?? null;
    },

    isStale(hostId, now = Date.now()) {
      const sample = latest.get(hostId);
      return sample === undefined || now - sample.ts > STALE_AFTER_MS;
    },

    series(hostId, range, now = Date.now()) {
      return querySeries(db, hostId, range, now);
    },
  };
}

export function sampleRow(hostId: string, sample: MetricSample) {
  return {
    hostId,
    ts: Math.floor(sample.ts),
    cpuPct: sample.cpu.pct,
    load1: sample.cpu.load1 ?? null,
    load5: sample.cpu.load5 ?? null,
    load15: sample.cpu.load15 ?? null,
    memUsed: Math.round(sample.mem.used),
    memTotal: Math.round(sample.mem.total),
    swapUsed: sample.swap ? Math.round(sample.swap.used) : null,
    swapTotal: sample.swap ? Math.round(sample.swap.total) : null,
    netRxBps: Math.round(sample.net.rxBps),
    netTxBps: Math.round(sample.net.txBps),
    uptimeS: Math.round(sample.uptimeSec),
    tempC: sample.tempC ?? null,
    diskJson: JSON.stringify(sample.disk),
  };
}

export function storeSample(db: AppDatabase, hostId: string, sample: MetricSample): void {
  db.insert(metricSamples).values(sampleRow(hostId, sample)).onConflictDoNothing().run();
}

type SeriesRow = {
  bucket: number;
  cpu_pct: number | null;
  mem_used: number | null;
  mem_total: number | null;
  swap_used: number | null;
  swap_total: number | null;
  net_rx_bps: number | null;
  net_tx_bps: number | null;
  uptime_s: number | null;
  temp_c: number | null;
};

/**
 * Downsampling happens here, not in the browser: **max** per metric so a spike
 * survives the average, with the last disk reading of each bucket for the disk
 * growth chart.
 */
export function querySeries(
  db: AppDatabase,
  hostId: string,
  range: MetricRange,
  now = Date.now(),
): MetricSeries {
  const step = RANGE_STEPS[range];
  // `step` is in seconds (what the API reports); timestamps are milliseconds.
  const stepMs = step * 1000;
  const since = now - RANGE_MS[range];

  const rows = db.all<SeriesRow>(sql`
    SELECT CAST(ts / ${stepMs} AS INTEGER) * ${stepMs} AS bucket,
           MAX(cpu_pct) AS cpu_pct,
           MAX(mem_used) AS mem_used,
           MAX(mem_total) AS mem_total,
           MAX(swap_used) AS swap_used,
           MAX(swap_total) AS swap_total,
           MAX(net_rx_bps) AS net_rx_bps,
           MAX(net_tx_bps) AS net_tx_bps,
           MAX(uptime_s) AS uptime_s,
           MAX(temp_c) AS temp_c
    FROM metric_samples
    WHERE host_id = ${hostId} AND ts >= ${since}
    GROUP BY bucket
    ORDER BY bucket
  `);

  const diskByBucket = new Map<number, MetricPoint['disk']>();
  const diskRows = db.all<{ bucket: number; disk_json: string | null }>(sql`
    SELECT bucket, disk_json FROM (
      SELECT CAST(ts / ${stepMs} AS INTEGER) * ${stepMs} AS bucket,
             ts,
             disk_json,
             ROW_NUMBER() OVER (PARTITION BY CAST(ts / ${stepMs} AS INTEGER) ORDER BY ts DESC) AS rn
      FROM metric_samples
      WHERE host_id = ${hostId} AND ts >= ${since}
    )
    WHERE rn = 1
  `);
  for (const row of diskRows) diskByBucket.set(row.bucket, parseDisk(row.disk_json));

  const points: MetricPoint[] = rows.map((row) => ({
    ts: row.bucket,
    cpuPct: row.cpu_pct,
    memUsed: row.mem_used,
    memTotal: row.mem_total,
    memPct: percent(row.mem_used, row.mem_total),
    swapUsed: row.swap_used,
    swapTotal: row.swap_total,
    netRxBps: row.net_rx_bps,
    netTxBps: row.net_tx_bps,
    uptimeSec: row.uptime_s,
    tempC: row.temp_c,
    disk: diskByBucket.get(row.bucket) ?? [],
  }));

  return { range, step, points };
}

function parseDisk(json: string | null): MetricPoint['disk'] {
  if (!json) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as MetricPoint['disk']) : [];
  } catch {
    return [];
  }
}

function percent(used: number | null, total: number | null): number | null {
  if (used === null || total === null || total <= 0) return null;
  return Math.round(Math.min(100, Math.max(0, (used / total) * 100)) * 10) / 10;
}
