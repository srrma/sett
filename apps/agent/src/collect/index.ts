import type { DiskInfo, MetricSample } from '@hearth/shared';
import { readlinkSync } from 'node:fs';
import si from 'systeminformation';

import { cpuUsage, parseProcStat, type CpuSnapshot } from './cpu.js';
import {
  backingWholeDisk,
  diskRates,
  parseDiskstats,
  parseMountInfo,
  parseMounts,
  shouldReportMount,
  wholeDiskForDevice,
  type DiskCounters,
  type Mount,
} from './disk.js';
import { parseLoadavg } from './loadavg.js';
import { buildMem, buildSwap, parseMeminfo } from './mem.js';
import { netSample, parseNetDev, type NetCounters } from './net.js';
import { listDir, procPath, readText, sysPath } from './paths.js';
import { parseThermalZones } from './temp.js';
import { percentage, round1, type Collector, type HostMetadata } from './types.js';
import { parseUptime } from './uptime.js';

export type CollectorOptions = {
  /** Tests force the portable or the Linux path instead of sniffing the platform. */
  platform?: 'linux' | 'portable';
  now?: () => number;
  /** First reading needs a second one; this is how far apart they are. */
  warmupMs?: number;
};

export type { Collector, HostMetadata } from './types.js';

export function createCollector(options: CollectorOptions = {}): Collector {
  const platform = options.platform ?? (process.platform === 'linux' ? 'linux' : 'portable');
  const now = options.now ?? (() => Date.now());
  return platform === 'linux'
    ? linuxCollector(now, options.warmupMs ?? 120)
    : portableCollector(now);
}

async function readMetadata(): Promise<HostMetadata> {
  const [os, cpu, mem] = await Promise.all([si.osInfo(), si.cpu(), si.mem()]);
  return {
    os: [os.distro, os.release].filter(Boolean).join(' ') || os.platform || 'unknown',
    kernel: os.kernel ?? '',
    arch: os.arch ?? process.arch,
    cpuModel: [cpu.manufacturer, cpu.brand].filter(Boolean).join(' ').trim(),
    cores: cpu.cores && cpu.cores > 0 ? cpu.cores : 1,
    memTotal: mem.total ?? 0,
    // Docker figures arrive with the container layer; empty until then.
    dockerVersion: '',
    composeVersion: '',
    hostname: os.hostname ?? '',
  };
}

function readIfPresent(path: string): string | null {
  try {
    return readText(path);
  } catch {
    return null;
  }
}

function readThermalZones(): number | null {
  let names: string[];
  try {
    names = listDir(sysPath('class', 'thermal')).filter((name) => /^thermal_zone\d+$/.test(name));
  } catch {
    return null;
  }
  const zones = names.flatMap((name) => {
    const content = readIfPresent(sysPath('class', 'thermal', name, 'temp'));
    return content === null ? [] : [{ name, content }];
  });
  return parseThermalZones(zones);
}

/**
 * Which whole disk a mount sits on. mountinfo's major:minor is the reliable
 * path for LVM and device-mapper volumes; the mounted device name is the
 * fallback, and network or FUSE mounts have neither.
 */
function wholeDiskForMount(
  mount: string,
  mounts: Map<string, Mount>,
  mountDevices: Map<string, string>,
): string | null {
  const device = mountDevices.get(mount);
  if (device) {
    try {
      const target = readlinkSync(sysPath('dev', 'block', device));
      const name = target.split('/').pop() ?? '';
      let slaves: string[] = [];
      try {
        slaves = listDir(sysPath('class', 'block', name, 'slaves'));
      } catch {
        slaves = [];
      }
      const whole = backingWholeDisk(name, slaves);
      if (whole) return whole;
    } catch {
      // Not every mount has a /sys/dev/block entry.
    }
  }
  const mounted = mounts.get(mount);
  return mounted ? wholeDiskForDevice(mounted.device) : null;
}

export function linuxCollector(now: () => number, warmupMs: number): Collector {
  let counters: {
    ts: number;
    cpu: CpuSnapshot | null;
    net: NetCounters;
    disk: DiskCounters;
  } | null = null;
  let metadata: HostMetadata | null = null;

  const read = () => ({
    ts: now(),
    cpu: parseProcStat(readIfPresent(procPath('stat')) ?? ''),
    net: parseNetDev(readIfPresent(procPath('net', 'dev')) ?? ''),
    disk: parseDiskstats(readIfPresent(procPath('diskstats')) ?? ''),
  });

  return {
    async metadata() {
      metadata ??= await readMetadata();
      return metadata;
    },

    async collect() {
      // The first reading has nothing to compare against, so take two.
      let previous = counters;
      if (previous === null) {
        previous = read();
        if (warmupMs > 0) await delay(warmupMs);
      }
      const current = read();
      counters = current;

      const seconds = Math.max(0, (current.ts - previous.ts) / 1000);
      const usage = previous.cpu && current.cpu ? cpuUsage(previous.cpu, current.cpu) : { pct: 0 };
      const net = netSample(previous.net, current.net, seconds);
      for (const iface of net.interfaces) {
        // The kernel's own view, not a guess from traffic: an idle interface is
        // still up.
        const state = readIfPresent(sysPath('class', 'net', iface.name, 'operstate'))?.trim();
        if (state) iface.up = state === 'up';
      }
      const rates = diskRates(previous.disk, current.disk, seconds);

      const memInfo = parseMeminfo(readIfPresent(procPath('meminfo')) ?? '');
      const mem = buildMem(memInfo);
      const swap = buildSwap(memInfo);

      const load = parseLoadavg(readIfPresent(procPath('loadavg')) ?? '');
      const uptimeSec =
        parseUptime(readIfPresent(procPath('uptime')) ?? '') ??
        Math.floor((await si.time())?.uptime ?? 0);

      const mounts = new Map(
        parseMounts(readIfPresent(procPath('mounts')) ?? '').map((entry) => [entry.mount, entry]),
      );
      const mountDevices = parseMountInfo(readIfPresent(procPath('self', 'mountinfo')) ?? '');
      // One unreadable mount list must not cost the whole sample.
      let filesystems: Awaited<ReturnType<typeof si.fsSize>> = [];
      let diskUnreadable = false;
      try {
        filesystems = await si.fsSize();
      } catch {
        diskUnreadable = true;
      }
      const disk: DiskInfo[] = [];
      for (const entry of filesystems) {
        if (!shouldReportMount(entry.mount, entry.type, entry.size)) continue;
        const whole = wholeDiskForMount(entry.mount, mounts, mountDevices);
        const rate = whole ? rates.get(whole) : undefined;
        disk.push({
          mount: entry.mount,
          fs: entry.type,
          total: Math.round(entry.size),
          used: Math.round(entry.used),
          pct: percentage(entry.used, entry.size),
          readBps: rate?.readBps ?? 0,
          writeBps: rate?.writeBps ?? 0,
        });
      }
      disk.sort((a, b) => a.mount.localeCompare(b.mount));

      const tempC = readThermalZones();

      const unavailable: string[] = [];
      if (swap === null) unavailable.push('swap');
      if (tempC === null) unavailable.push('tempC');
      if (load === null) unavailable.push('load');
      // No disk reading is reported as missing, never as an empty list that
      // looks like an answer.
      if (diskUnreadable || disk.length === 0) unavailable.push('disk');

      const sample: MetricSample = {
        ts: current.ts,
        cpu: { pct: usage.pct, cores: current.cpu?.cores.length || 1 },
        mem,
        swap,
        disk,
        net: { rxBps: net.rxBps, txBps: net.txBps, interfaces: net.interfaces },
        uptimeSec,
        tempC,
        unavailable,
      };
      if (usage.perCore) sample.cpu.perCore = usage.perCore;
      if (load) {
        sample.cpu.load1 = load.load1;
        sample.cpu.load5 = load.load5;
        sample.cpu.load15 = load.load15;
      }
      return sample;
    },
  };
}

/**
 * Development on a machine without procfs. systeminformation gives real numbers
 * for CPU, memory, filesystems and network, so `pnpm dev` on a laptop shows a
 * live dashboard. Disk read/write rates are the machine-wide aggregate, which
 * is fine for one disk and approximate for several.
 */
export function portableCollector(now: () => number): Collector {
  let previous: { ts: number; net: Map<string, { rx: number; tx: number }> } | null = null;
  let metadata: HostMetadata | null = null;

  return {
    async metadata() {
      metadata ??= await readMetadata();
      return metadata;
    },

    async collect() {
      const ts = now();
      const [load, mem, filesystems, interfaces, disksIo, time] = await Promise.all([
        si.currentLoad(),
        si.mem(),
        si.fsSize(),
        si.networkStats(),
        si.disksIO(),
        si.time(),
      ]);

      const seconds = previous ? Math.max(0.001, (ts - previous.ts) / 1000) : 0;
      const net: NetCounters = new Map();
      for (const entry of interfaces) {
        if (!entry.iface) continue;
        net.set(entry.iface, {
          rx: Math.round(entry.rx_bytes ?? 0),
          tx: Math.round(entry.tx_bytes ?? 0),
        });
      }
      const netValues = netSample(previous?.net ?? null, net, seconds);
      previous = { ts, net };
      const operstate = new Map(interfaces.map((entry) => [entry.iface, entry.operstate]));
      for (const iface of netValues.interfaces) {
        const state = operstate.get(iface.name);
        if (state) iface.up = state === 'up';
      }

      const available = Math.max(0, mem.available ?? mem.free ?? 0);
      const total = mem.total ?? 0;
      const used = Math.max(0, total - available);
      const diskReadBps = Math.round(disksIo.rIO_sec ?? 0);
      const diskWriteBps = Math.round(disksIo.wIO_sec ?? 0);

      const disk: DiskInfo[] = [];
      for (const entry of filesystems) {
        if (!shouldReportMount(entry.mount, entry.type, entry.size)) continue;
        disk.push({
          mount: entry.mount,
          fs: entry.type,
          total: Math.round(entry.size),
          used: Math.round(entry.used),
          pct: percentage(entry.used, entry.size),
          // shortcut: one machine-wide IO rate across mounts, non-Linux dev only
          readBps: diskReadBps,
          writeBps: diskWriteBps,
        });
      }
      disk.sort((a, b) => a.mount.localeCompare(b.mount));

      let tempC: number | null = null;
      try {
        const temperature = await si.cpuTemperature();
        if (typeof temperature.main === 'number' && temperature.main > 0) {
          tempC = round1(temperature.main);
        }
      } catch {
        tempC = null;
      }

      const swapTotal = mem.swaptotal ?? 0;
      const swap =
        swapTotal > 0
          ? {
              used: Math.max(0, swapTotal - (mem.swapfree ?? 0)),
              total: swapTotal,
              pct: percentage(Math.max(0, swapTotal - (mem.swapfree ?? 0)), swapTotal),
            }
          : null;

      const unavailable: string[] = [];
      if (swap === null) unavailable.push('swap');
      if (tempC === null) unavailable.push('tempC');
      if (disk.length === 0) unavailable.push('disk');

      const sample: MetricSample = {
        ts,
        cpu: {
          pct: round1(Math.min(100, Math.max(0, load.currentLoad ?? 0))),
          cores: load.cpus?.length || 1,
        },
        mem: { used, total, available, pct: percentage(used, total) },
        swap,
        disk,
        net: { rxBps: netValues.rxBps, txBps: netValues.txBps, interfaces: netValues.interfaces },
        uptimeSec: Math.floor(time?.uptime ?? 0),
        tempC,
        unavailable,
      };
      if (load.avgLoad !== undefined) {
        sample.cpu.load1 = round1(load.avgLoad);
      }
      const perCore = load.cpus?.map((core) => round1(core.load));
      if (perCore && perCore.length > 0) sample.cpu.perCore = perCore;
      return sample;
    },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
