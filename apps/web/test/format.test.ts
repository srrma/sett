import { describe, expect, it } from 'vitest';

import {
  formatBytes,
  formatBytesPair,
  formatPercent,
  formatRate,
  formatUptime,
  formatWhen,
  stripAnsi,
  temperatureText,
} from '../src/format.js';
import { barPercent, barTone, sparklinePoints } from '../src/sparkline.js';

describe('formatted numbers', () => {
  it('gives bytes a human unit', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(6_100_000_000)).toBe('6.1 GB');
    expect(formatBytes(16_000_000_000)).toBe('16 GB');
    expect(formatBytesPair(6_100_000_000, 16_000_000_000)).toBe('6.1 GB of 16 GB');
  });

  it('converts network rates to bits per second', () => {
    expect(formatRate(1_500_000)).toBe('12 Mbit/s');
    expect(formatRate(125_000)).toBe('1 Mbit/s');
    expect(formatRate(0)).toBe('0 bit/s');
  });

  it('rounds a percentage and never prints a bare dash for a real zero', () => {
    expect(formatPercent(34.24)).toBe('34.2%');
    expect(formatPercent(0)).toBe('0%');
    expect(formatPercent(null)).toBe('—');
  });

  it('says how long something has been up in the largest useful unit', () => {
    expect(formatUptime(1_036_800)).toBe('12 days');
    expect(formatUptime(7200)).toBe('2 hours');
    expect(formatUptime(300)).toBe('5 minutes');
    expect(formatUptime(86_400)).toBe('1 day');
  });

  it('is relative when fresh and absolute when old', () => {
    const now = 1_700_000_000_000;
    expect(formatWhen(now - 30_000, now)).toBe('30 seconds ago');
    expect(formatWhen(now - 5 * 60_000, now)).toBe('5 minutes ago');
    expect(formatWhen(now - 3 * 3600_000, now)).toBe('3 hours ago');
    expect(formatWhen(now - 30 * 3600_000, now)).toBe('yesterday');
    expect(formatWhen(null, now)).toBe('never');
  });

  it('keeps a temperature readable', () => {
    expect(temperatureText(47.5)).toBe('48 °C');
    expect(temperatureText(null)).toBe('—');
  });

  it('removes terminal colour codes from container output', () => {
    expect(stripAnsi('\u001b[0;39m[init] Starting')).toBe('[init] Starting');
    expect(stripAnsi('\u001b[1;32mdone\u001b[0m')).toBe('done');
    // A cursor/capability query from the Java console is not text either.
    expect(stripAnsi('\u001b[?u\u001b[?2026$p')).toBe('');
  });
});

describe('bars and sparklines', () => {
  it('clamps a bar and picks a tone', () => {
    expect(barPercent(61, 100)).toBe(61);
    expect(barPercent(200, 100)).toBe(100);
    expect(barPercent(null, 100)).toBe(0);
    expect(barTone(40)).toBe('ok');
    expect(barTone(90)).toBe('warning');
    expect(barTone(99)).toBe('danger');
  });

  it('draws the shape of a series, or nothing for an empty one', () => {
    expect(sparklinePoints([], 60, 20)).toBe('');
    expect(sparklinePoints([0], 60, 20)).toBe('0,20');
    expect(sparklinePoints([100, 0], 60, 20)).toBe('0,0 60,20');
    // values above the ceiling are clamped rather than drawn off the chart
    expect(sparklinePoints([500], 60, 20)).toBe('0,0');
  });
});
