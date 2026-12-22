import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { metricSampleSchema } from '@hearth/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createCollector } from '../src/collect/index.js';

const fixtures = fileURLToPath(new URL('./fixtures', import.meta.url));

describe('collector reading fixture files', () => {
  const savedProc = process.env.HEARTH_HOST_PROC;
  const savedSys = process.env.HEARTH_HOST_SYS;

  beforeEach(() => {
    process.env.HEARTH_HOST_PROC = join(fixtures, 'proc');
    process.env.HEARTH_HOST_SYS = join(fixtures, 'sys');
  });

  afterEach(() => {
    restore('HEARTH_HOST_PROC', savedProc);
    restore('HEARTH_HOST_SYS', savedSys);
  });

  it('honours HEARTH_HOST_PROC and reports the machine it was pointed at', async () => {
    let clock = 1_000_000;
    const collector = createCollector({ platform: 'linux', warmupMs: 0, now: () => clock++ });

    const sample = await collector.collect();

    expect(metricSampleSchema.safeParse(sample).success).toBe(true);
    expect(sample.cpu.cores).toBe(4);
    expect(sample.mem.total).toBe(16_384_000 * 1024);
    expect(sample.uptimeSec).toBe(1_036_800);
    expect(sample.swap).toBeNull();
    expect(sample.unavailable).toContain('swap');
    expect(sample.tempC).toBe(45);
    expect(sample.net.interfaces.some((iface) => iface.name === 'eth0')).toBe(true);
  });

  it('no_sensor_reports_null_and_lists_unavailable', async () => {
    const sysDir = mkdtempSync(join(tmpdir(), 'hearth-sys-'));
    try {
      process.env.HEARTH_HOST_SYS = sysDir;
      let clock = 2_000_000;
      const collector = createCollector({ platform: 'linux', warmupMs: 0, now: () => clock++ });

      const sample = await collector.collect();

      expect(sample.tempC ?? null).toBeNull();
      expect(sample.unavailable).toContain('tempC');

      const echoed = metricSampleSchema.safeParse(sample);
      expect(echoed.success).toBe(true);
    } finally {
      rmSync(sysDir, { recursive: true, force: true });
    }
  });
});

function restore(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}
