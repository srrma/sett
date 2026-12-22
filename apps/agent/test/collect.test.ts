import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { cpuUsage, parseProcStat } from '../src/collect/cpu.js';
import {
  backingWholeDisk,
  diskRates,
  isWholeDisk,
  parseDiskstats,
  parseMountInfo,
  parseMounts,
  shouldReportMount,
  wholeDiskForDevice,
} from '../src/collect/disk.js';
import { parseLoadavg } from '../src/collect/loadavg.js';
import { buildMem, buildSwap, parseMeminfo } from '../src/collect/mem.js';
import { isVirtualInterface, netSample, parseNetDev } from '../src/collect/net.js';
import { parseThermalZones } from '../src/collect/temp.js';
import { parseUptime } from '../src/collect/uptime.js';

function fixture(path: string): string {
  return readFileSync(fileURLToPath(new URL(`./fixtures/${path}`, import.meta.url)), 'utf8');
}

const NET_HEADER = `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls frame compressed
`;

/** Four per-core lines whose busy and idle halves both grow by `busy`. */
function cores(busy: number): string[] {
  return [0, 1, 2, 3].map((index) => `cpu${index} ${busy} 0 0 ${busy} 0 0 0 0 0 0`);
}

describe('memory', () => {
  it('reads totals and available from /proc/meminfo', () => {
    const info = parseMeminfo(fixture('proc/meminfo'));
    expect(info.total).toBe(16_384_000 * 1024);
    expect(info.available).toBe(9_800_000 * 1024);
    const mem = buildMem(info);
    expect(mem.used).toBe((16_384_000 - 9_800_000) * 1024);
    expect(mem.pct).toBe(40.2);
  });

  it('no_swap_reports_null_not_zero', () => {
    const swap = buildSwap(parseMeminfo(fixture('proc/meminfo')));
    expect(swap).toBeNull();
  });

  it('reports swap when the host has it', () => {
    const info = parseMeminfo(
      'MemTotal: 1000 kB\nMemAvailable: 500 kB\nSwapTotal: 2000 kB\nSwapFree: 1500 kB\n',
    );
    expect(buildSwap(info)).toEqual({ used: 500 * 1024, total: 2000 * 1024, pct: 25 });
  });

  it('falls back to free plus buffers and cache when MemAvailable is absent', () => {
    const info = parseMeminfo(
      'MemTotal: 1000 kB\nMemFree: 200 kB\nBuffers: 50 kB\nCached: 150 kB\n',
    );
    expect(info.available).toBe(400 * 1024);
    expect(info.cached).toBe(150 * 1024);
  });
});

describe('cpu', () => {
  it('computes the busy share from two /proc/stat readings', () => {
    const before = parseProcStat(['cpu  200 0 0 700 100 0 0 0 0 0', ...cores(100)].join('\n'));
    const after = parseProcStat(['cpu  400 0 0 900 100 0 0 0 0 0', ...cores(150)].join('\n'));

    expect(before).not.toBeNull();
    const usage = cpuUsage(before!, after!);
    expect(usage.pct).toBe(50);
    expect(usage.perCore).toEqual([50, 50, 50, 50]);
  });

  it('reports 0 for an unreadable /proc/stat rather than guessing', () => {
    expect(parseProcStat('')).toBeNull();
    expect(parseProcStat('intr 1 2 3')).toBeNull();
  });
});

describe('load average and uptime', () => {
  it('reads the three load figures', () => {
    expect(parseLoadavg(fixture('proc/loadavg'))).toEqual({ load1: 0.8, load5: 0.6, load15: 0.5 });
  });

  it('reads whole seconds of uptime', () => {
    expect(parseUptime(fixture('proc/uptime'))).toBe(1_036_800);
    expect(parseUptime('garbage')).toBeNull();
  });
});

describe('temperature', () => {
  it('no_sensor_reports_null_and_lists_unavailable', () => {
    expect(parseThermalZones([])).toBeNull();
    expect(parseThermalZones([{ name: 'thermal_zone0', content: '0\n' }])).toBeNull();
    expect(parseThermalZones([{ name: 'thermal_zone0', content: '-274000\n' }])).toBeNull();
  });

  it('takes the hottest real zone in celsius', () => {
    const zones = [
      { name: 'thermal_zone0', content: '45000\n' },
      { name: 'thermal_zone1', content: '52000\n' },
    ];
    expect(parseThermalZones(zones)).toBe(52);
  });
});

describe('disk', () => {
  it('disk_delta_ignores_partitions', () => {
    const counters = parseDiskstats(fixture('proc/diskstats'));
    expect([...counters.keys()].sort()).toEqual(['nvme0n1', 'sda', 'sdb']);
    // whole disks keep their own counters, partitions and virtual devices are dropped
    expect(counters.get('sda')).toEqual({ read: 2000 * 512, write: 4000 * 512 });
    expect(counters.has('sda1')).toBe(false);
    expect(counters.has('nvme0n1p1')).toBe(false);
    expect(counters.has('loop0')).toBe(false);
    expect(counters.has('dm-0')).toBe(false);
  });

  it('turns counter deltas into per-second rates', () => {
    const before = new Map([['sda', { read: 0, write: 0 }]]);
    const after = new Map([['sda', { read: 1024, write: 2048 }]]);
    expect(diskRates(before, after, 2).get('sda')).toEqual({ readBps: 512, writeBps: 1024 });
  });

  it('names whole disks and their partitions', () => {
    expect(isWholeDisk('sda')).toBe(true);
    expect(isWholeDisk('sda1')).toBe(false);
    expect(isWholeDisk('nvme0n1')).toBe(true);
    expect(isWholeDisk('nvme0n1p1')).toBe(false);
    expect(isWholeDisk('mmcblk0')).toBe(true);
    expect(isWholeDisk('mmcblk0p1')).toBe(false);
    expect(wholeDiskForDevice('/dev/sda1')).toBe('sda');
    expect(wholeDiskForDevice('/dev/nvme0n1p2')).toBe('nvme0n1');
    expect(wholeDiskForDevice('/dev/mapper/vg-root')).toBeNull();
  });

  it('unescapes mount paths and hides restricting filesystems', () => {
    const mounts = parseMounts(fixture('proc/mounts'));
    expect(mounts.some((entry) => entry.mount === '/home/me backup')).toBe(true);

    expect(shouldReportMount('/', 'ext4', 500e9)).toBe(true);
    expect(shouldReportMount('/run', 'tmpfs', 300e6)).toBe(false);
    expect(shouldReportMount('/var/lib/docker/overlay2/abc/merged', 'overlay', 900e9)).toBe(false);
    expect(shouldReportMount('/srv', 'ext4', 100e9)).toBe(true);
    expect(shouldReportMount('/weird', 'ext4', 500e6)).toBe(false);
  });

  it('follows an LVM mount back to the disk that holds it', () => {
    const info = parseMountInfo(
      '36 35 253:0 / / rw,relatime - ext4 /dev/mapper/vg-root rw\n' +
        '37 36 8:1 / /boot ext4 rw,relatime - ext4 /dev/sda1 rw\n',
    );
    expect(info.get('/')).toBe('253:0');
    expect(info.get('/boot')).toBe('8:1');

    // /dev/mapper/vg-root is device-mapper dm-0 over the partition sda3.
    expect(backingWholeDisk('dm-0', ['sda3'])).toBe('sda');
    expect(backingWholeDisk('dm-0', ['nvme0n1p2'])).toBe('nvme0n1');
    expect(backingWholeDisk('sda', [])).toBe('sda');
    expect(backingWholeDisk('dm-0', [])).toBeNull();
  });
});

describe('network', () => {
  it('net_delta_ignores_loopback_and_veth', () => {
    const before = parseNetDev(fixture('proc/net/dev'));
    const after = parseNetDev(
      fixture('proc/net/dev')
        .replace('    lo:  100000', '    lo:  999000')
        .replace('  eth0: 5000000', '  eth0: 5002000')
        .replace('docker0:  300000', 'docker0:  600000')
        .replace('veth123:   50000', 'veth123:  999000'),
    );

    const sample = netSample(before, after, 1);
    expect(sample.rxBps).toBe(2000); // eth0 only
    expect(sample.txBps).toBe(0);
    expect(sample.interfaces.find((iface) => iface.name === 'lo')?.virtual).toBe(true);
    expect(sample.interfaces.find((iface) => iface.name === 'eth0')?.virtual).toBe(false);
    expect(isVirtualInterface('veth123')).toBe(true);
    expect(isVirtualInterface('eth0')).toBe(false);
    // A VPN is often the only uplink; its traffic is real, not a duplicate.
    expect(isVirtualInterface('wg0')).toBe(false);
    expect(isVirtualInterface('tailscale0')).toBe(false);
  });

  it('reports 0 rather than a negative rate when counters reset', () => {
    const before = parseNetDev(`${NET_HEADER} eth0: 5000 0 0 0 0 0 0 0 100 0 0 0 0 0 0 0\n`);
    const after = parseNetDev(`${NET_HEADER} eth0: 10 0 0 0 0 0 0 0 5 0 0 0 0 0 0 0\n`);
    expect(netSample(before, after, 1).rxBps).toBe(0);
  });
});
