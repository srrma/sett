import { percentage } from './types.js';

export type MemInfo = {
  total: number;
  available: number;
  cached: number | null;
  swapTotal: number;
  swapFree: number;
};

export type MemSample = {
  used: number;
  total: number;
  available: number;
  cached?: number;
  pct: number;
};

export type SwapSample = { used: number; total: number; pct: number } | null;

/**
 * /proc/meminfo. `used` is total minus available, never `free`'s "used" column,
 * which double counts buffers and cache.
 */
export function parseMeminfo(text: string): MemInfo {
  const fields = new Map<string, number>();
  for (const line of text.split('\n')) {
    const match = /^(\w+):\s+(\d+)/.exec(line);
    if (match?.[1] && match[2]) fields.set(match[1], Number(match[2]) * 1024);
  }

  const total = fields.get('MemTotal') ?? 0;
  const memFree = fields.get('MemFree') ?? 0;
  const cachedRaw = (fields.get('Cached') ?? 0) + (fields.get('SReclaimable') ?? 0);
  const available =
    fields.get('MemAvailable') ?? memFree + (fields.get('Buffers') ?? 0) + cachedRaw;

  return {
    total,
    available,
    cached: fields.has('Cached') ? cachedRaw : null,
    swapTotal: fields.get('SwapTotal') ?? 0,
    swapFree: fields.get('SwapFree') ?? 0,
  };
}

export function buildMem(info: MemInfo): MemSample {
  const used = Math.max(0, info.total - info.available);
  const sample: MemSample = {
    used,
    total: info.total,
    available: info.available,
    pct: percentage(used, info.total),
  };
  if (info.cached !== null) sample.cached = info.cached;
  return sample;
}

/** No swap (or a zram-only host with none configured) is `null`, never a 0/0 bar. */
export function buildSwap(info: MemInfo): SwapSample {
  if (info.swapTotal <= 0) return null;
  const used = Math.max(0, info.swapTotal - info.swapFree);
  return { used, total: info.swapTotal, pct: percentage(used, info.swapTotal) };
}
