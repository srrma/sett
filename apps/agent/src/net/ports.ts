import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { PortUse } from '@hearth/shared';

import { envOr } from '../env.js';

/**
 * A listening socket in `/proc/net/tcp` (or tcp6/udp): local address is hex,
 * port is the part after the colon, and state 0A is LISTEN.
 */
export function parseProcNet(contents: string, proto: 'tcp' | 'udp'): PortUse[] {
  const ports = new Map<number, PortUse>();
  for (const line of contents.split('\n').slice(1)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 4) continue;
    const local = fields[1];
    const state = fields[3];
    if (!local || !state) continue;
    if (proto === 'tcp' && state !== '0A') continue;
    // Unconnected UDP sockets bound to a port report state 07.
    if (proto === 'udp' && state !== '07' && state !== '0A') continue;
    const colon = local.lastIndexOf(':');
    if (colon < 0) continue;
    const port = Number.parseInt(local.slice(colon + 1), 16);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    ports.set(port, { port, proto });
  }
  return [...ports.values()];
}

/** Ports bound on the host. A non-Linux host without procfs has none to report. */
export function listListeningPorts(
  procRoot = envOr(process.env.HEARTH_HOST_PROC, '/proc'),
): PortUse[] {
  const found = new Map<string, PortUse>();
  for (const [file, proto] of [
    ['tcp', 'tcp'],
    ['tcp6', 'tcp'],
    ['udp', 'udp'],
    ['udp6', 'udp'],
  ] as const) {
    let contents: string;
    try {
      contents = readFileSync(join(procRoot, 'net', file), 'utf8');
    } catch {
      continue;
    }
    for (const entry of parseProcNet(contents, proto)) {
      // A dual-stack socket appears in both tcp and tcp6; one entry is enough.
      found.set(`${entry.proto}:${entry.port}`, entry);
    }
  }
  return [...found.values()].sort((a, b) => a.port - b.port || a.proto.localeCompare(b.proto));
}
