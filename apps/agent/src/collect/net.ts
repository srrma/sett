export type NetCounters = Map<string, { rx: number; tx: number }>;

export type NetIfaceRates = {
  name: string;
  rxBps: number;
  txBps: number;
  up: boolean;
  virtual: boolean;
};

export type NetSample = {
  rxBps: number;
  txBps: number;
  interfaces: NetIfaceRates[];
};

/**
 * /proc/net/dev. Byte counts per interface; `lo`, container bridges and veth
 * pairs are counted in the interface list but kept out of the host total, or a
 * busy container would look like WAN traffic.
 */
export function parseNetDev(text: string): NetCounters {
  const counters: NetCounters = new Map();

  for (const line of text.split('\n')) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const name = line.slice(0, colon).trim();
    if (!name || name === 'face') continue;

    const fields = line
      .slice(colon + 1)
      .trim()
      .split(/\s+/);
    const rx = Number(fields[0]);
    const tx = Number(fields[8]);
    if (!Number.isFinite(rx) || !Number.isFinite(tx)) continue;
    counters.set(name, { rx, tx });
  }

  return counters;
}

/**
 * Bridges and loopback duplicate traffic that the physical interface already
 * counted. A VPN interface (wg, tun, tailscale, zt) is not a duplicate: it is
 * often the machine's only uplink, so it stays in the host total.
 */
const VIRTUAL_PREFIXES = ['lo', 'docker', 'veth', 'br-', 'virbr', 'vnet', 'tap'];

export function isVirtualInterface(name: string): boolean {
  return VIRTUAL_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function netSample(
  previous: NetCounters | null,
  current: NetCounters,
  seconds: number,
): NetSample {
  const interfaces: NetIfaceRates[] = [];
  let rxTotal = 0;
  let txTotal = 0;

  for (const [name, counters] of current) {
    const before = previous?.get(name);
    const rxBps = rate(before?.rx, counters.rx, seconds);
    const txBps = rate(before?.tx, counters.tx, seconds);
    const virtual = isVirtualInterface(name);

    interfaces.push({ name, rxBps, txBps, up: true, virtual });
    if (!virtual) {
      rxTotal += rxBps;
      txTotal += txBps;
    }
  }

  interfaces.sort((a, b) => a.name.localeCompare(b.name));
  return { rxBps: Math.round(rxTotal), txBps: Math.round(txTotal), interfaces };
}

function rate(before: number | undefined, current: number, seconds: number): number {
  if (before === undefined || seconds <= 0 || current < before) return 0;
  return Math.round((current - before) / seconds);
}
