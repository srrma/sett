export type CpuTicks = { busy: number; total: number };

export type CpuSnapshot = { total: CpuTicks; cores: CpuTicks[] };

/**
 * /proc/stat's `cpu` and `cpuN` lines, in jiffies. Machine-local no-flow: idle
 * plus iowait is time the CPU was not doing work.
 */
export function parseProcStat(text: string): CpuSnapshot | null {
  let total: CpuTicks | null = null;
  const cores: CpuTicks[] = [];

  for (const line of text.split('\n')) {
    const match = /^(cpu\d*)\s+(.*)$/.exec(line);
    if (!match?.[1] || match[2] === undefined) continue;

    const ticks = match[2]
      .trim()
      .split(/\s+/)
      .slice(0, 8)
      .map((value) => Number(value) || 0);
    const [user = 0, nice = 0, system = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] =
      ticks;
    const sum = user + nice + system + idle + iowait + irq + softirq + steal;

    const entry: CpuTicks = { busy: sum - idle - iowait, total: sum };
    if (match[1] === 'cpu') {
      total = entry;
    } else {
      cores.push(entry);
    }
  }

  if (total === null) return null;
  return { total, cores };
}

export type CpuUsage = { pct: number; perCore?: number[] };

/**
 * Percentages from the difference between two readings. On the first reading
 * there is no difference, so the caller takes a second one rather than report a
 * zero it cannot justify.
 */
export function cpuUsage(previous: CpuSnapshot, current: CpuSnapshot): CpuUsage {
  const pct = percentage(previous.total, current.total);
  const perCore = current.cores.map((core, index) => {
    const before = previous.cores[index];
    return before ? percentage(before, core) : 0;
  });

  const usage: CpuUsage = { pct };
  if (perCore.length > 0 && perCore.length === previous.cores.length) usage.perCore = perCore;
  return usage;
}

function percentage(previous: CpuTicks, current: CpuTicks): number {
  const totalDelta = current.total - previous.total;
  if (totalDelta <= 0) return 0;
  const busyDelta = current.busy - previous.busy;
  return Math.round(Math.min(100, Math.max(0, (busyDelta / totalDelta) * 100)) * 10) / 10;
}
