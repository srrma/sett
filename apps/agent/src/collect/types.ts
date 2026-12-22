import type { MetricSample } from '@hearth/shared';

/**
 * What the agent reports about the machine itself, once per connection.
 * Matches `hostInfoSchema` in `packages/shared`.
 */
export type HostMetadata = {
  os: string;
  kernel: string;
  arch: string;
  cpuModel: string;
  cores: number;
  memTotal: number;
  dockerVersion: string;
  composeVersion: string;
  hostname: string;
};

/**
 * One host's metric source. The local host runs this in-process; a remote host
 * runs the same code behind the agent link, so nothing above it branches on
 * where the numbers came from.
 */
export interface Collector {
  metadata(): Promise<HostMetadata>;
  collect(): Promise<MetricSample>;
}

export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** Percentage, guarded against a zero denominator and clamped to 0..100. */
export function percentage(part: number, whole: number): number {
  if (whole <= 0) return 0;
  return round1(Math.min(100, Math.max(0, (part / whole) * 100)));
}
