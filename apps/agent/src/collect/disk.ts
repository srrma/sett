export type DiskCounters = Map<string, { read: number; write: number }>;

export type Mount = { device: string; mount: string; fsType: string };

const EXCLUDED_DEVICE_PREFIXES = [
  'loop',
  'ram',
  'sr',
  'fd',
  'dm-',
  'md',
  'nbd',
  'zram',
  'rbd',
  'drbd',
];

const PARTITION_PATTERNS = [
  /^(sd[a-z]+|vd[a-z]+|hd[a-z]+|xvd[a-z]+|dasd[a-z]+)\d+$/,
  /^mmcblk\d+p\d+$/,
  /^nvme\d+n\d+p\d+$/,
];

/**
 * /proc/diskstats counts whole disks and their partitions separately. Summing
 * both double counts, so only whole disks are kept: `sda` yes, `sda1` no;
 * `nvme0n1` yes, `nvme0n1p1` no.
 */
export function isWholeDisk(name: string): boolean {
  if (EXCLUDED_DEVICE_PREFIXES.some((prefix) => name.startsWith(prefix))) return false;
  if (PARTITION_PATTERNS.some((pattern) => pattern.test(name))) return false;
  return /^(sd[a-z]+|vd[a-z]+|hd[a-z]+|xvd[a-z]+|dasd[a-z]+|mmcblk\d+|nvme\d+n\d+|pmem\d+)$/.test(
    name,
  );
}

/** Sectors are 512 bytes; fields 5 and 9 are sectors read and written. */
export function parseDiskstats(text: string): DiskCounters {
  const counters: DiskCounters = new Map();

  for (const line of text.split('\n')) {
    const fields = line.trim().split(/\s+/);
    const name = fields[2];
    if (!name || !isWholeDisk(name)) continue;

    const sectorsRead = Number(fields[5]);
    const sectorsWritten = Number(fields[9]);
    if (!Number.isFinite(sectorsRead) || !Number.isFinite(sectorsWritten)) continue;

    counters.set(name, { read: sectorsRead * 512, write: sectorsWritten * 512 });
  }

  return counters;
}

export function parseMounts(text: string): Mount[] {
  const mounts: Mount[] = [];
  for (const line of text.split('\n')) {
    const fields = line.split(/\s+/);
    const [device, mount, fsType] = fields;
    if (!device || !mount || !fsType) continue;
    mounts.push({ device: unescape(device), mount: unescape(mount), fsType });
  }
  return mounts;
}

/**
 * `/proc/self/mountinfo` names each mount's device by major:minor, which is how
 * a mount on an LVM volume (`/dev/mapper/vg-root`) is traced back to a real
 * disk. The mount point is field 5 and the device field 3, 1-based.
 */
export function parseMountInfo(text: string): Map<string, string> {
  const devices = new Map<string, string>();
  for (const line of text.split('\n')) {
    const fields = line.trim().split(/\s+/);
    const device = fields[2];
    const mount = fields[4];
    if (device && mount && /^\d+:\d+$/.test(device)) devices.set(unescape(mount), device);
  }
  return devices;
}

/**
 * A device-mapper volume is not in `/proc/diskstats` in a usable way; its
 * backing partition is. One level of `slaves` is enough for plain LVM.
 */
export function backingWholeDisk(deviceName: string, slaves: string[]): string | null {
  if (isWholeDisk(deviceName)) return deviceName;
  for (const slave of slaves) {
    const whole = wholeDiskForDevice(`/dev/${slave}`);
    if (whole) return whole;
  }
  // shortcut: one level of slaves; LVM on LUKS needs a recursive walk
  return null;
}

/** `/dev/sda2` and `/dev/nvme0n1p1` belong to `sda` and `nvme0n1`. */
export function wholeDiskForDevice(device: string): string | null {
  const name = device.replace(/^\/dev\//, '');
  if (name.startsWith('mapper/') || name.includes('/')) return null;
  if (isWholeDisk(name)) return name;
  const stripped = name
    .replace(/^(sd[a-z]+|vd[a-z]+|hd[a-z]+|xvd[a-z]+|dasd[a-z]+)\d+$/, '$1')
    .replace(/^(mmcblk\d+|nvme\d+n\d+)p\d+$/, '$1');
  return stripped === name ? null : stripped;
}

const EXCLUDED_FS_TYPES = new Set([
  'tmpfs',
  'devtmpfs',
  'overlay',
  'squashfs',
  'proc',
  'sysfs',
  'cgroup',
  'cgroup2',
  'nsfs',
  'ramfs',
  'autofs',
  'debugfs',
  'tracefs',
  'securityfs',
  'pstore',
  'bpf',
  'configfs',
  'fusectl',
  'mqueue',
  'hugetlbfs',
  'devpts',
  'efivarfs',
  'binfmt_misc',
]);

const EXCLUDED_MOUNT_PREFIXES = ['/proc', '/sys', '/snap', '/run', '/dev', '/var/lib/docker'];

const KEPT_MOUNT_PREFIXES = ['/home', '/var', '/srv', '/mnt', '/media'];

/**
 * The degradation matrix's "restricting filesystem" row: a container overlay or
 * a tmpfs must never be shown as a 100 % full root filesystem.
 */
export function shouldReportMount(mount: string, fsType: string, sizeBytes: number): boolean {
  if (EXCLUDED_FS_TYPES.has(fsType)) return false;
  if (
    EXCLUDED_MOUNT_PREFIXES.some((prefix) => mount === prefix || mount.startsWith(`${prefix}/`))
  ) {
    return false;
  }
  if (mount === '/') return true;
  if (KEPT_MOUNT_PREFIXES.some((prefix) => mount === prefix || mount.startsWith(`${prefix}/`))) {
    return true;
  }
  return sizeBytes >= 1024 * 1024 * 1024;
}

export type DiskRates = Map<string, { readBps: number; writeBps: number }>;

export function diskRates(
  previous: DiskCounters | null,
  current: DiskCounters,
  seconds: number,
): DiskRates {
  const rates: DiskRates = new Map();
  for (const [name, counters] of current) {
    const before = previous?.get(name);
    const read = before && seconds > 0 ? Math.max(0, counters.read - before.read) / seconds : 0;
    const write = before && seconds > 0 ? Math.max(0, counters.write - before.write) / seconds : 0;
    rates.set(name, { readBps: Math.round(read), writeBps: Math.round(write) });
  }
  return rates;
}

function unescape(value: string): string {
  return value
    .replace(/\\040/g, ' ')
    .replace(/\\011/g, '\t')
    .replace(/\\012/g, '\n')
    .replace(/\\134/g, '\\');
}
