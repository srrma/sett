import type { HostDetail, HostStatus, HostSummary, MetricSample } from '@hearth/shared';
import { eq } from 'drizzle-orm';

import type { AppDatabase } from '../db/index.js';
import { hosts } from '../db/schema.js';
import { newId } from '../ids.js';

export const LOCAL_HOST_ID = 'local';

export type HostRow = typeof hosts.$inferSelect;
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

export function ensureLocalHost(
  db: AppDatabase,
  metadata: HostMetadata | null,
  now = Date.now(),
): HostRow {
  const existing = db.select().from(hosts).where(eq(hosts.id, LOCAL_HOST_ID)).get();
  if (!existing) {
    db.insert(hosts)
      .values({
        id: LOCAL_HOST_ID,
        name: metadata?.hostname || 'this-machine',
        kind: 'local',
        status: 'unknown',
        labels: '{}',
        maintenance: 0,
        createdAt: now,
      })
      .run();
  }

  if (metadata) {
    // The display name is set once, at insert: a name the owner changes later
    // must not be replaced by the hostname on the next boot.
    db.update(hosts)
      .set({
        osName: metadata.os,
        kernel: metadata.kernel,
        arch: metadata.arch,
        cpuModel: metadata.cpuModel,
        cpuCores: metadata.cores,
        memTotal: metadata.memTotal,
        dockerVersion: metadata.dockerVersion || null,
        composeVersion: metadata.composeVersion || null,
      })
      .where(eq(hosts.id, LOCAL_HOST_ID))
      .run();
  }

  return getHost(db, LOCAL_HOST_ID) as HostRow;
}

export function getHost(db: AppDatabase, id: string): HostRow | null {
  return db.select().from(hosts).where(eq(hosts.id, id)).get() ?? null;
}

export function listHosts(db: AppDatabase): HostRow[] {
  return db.select().from(hosts).all();
}

export function markSeen(db: AppDatabase, id: string, status: HostStatus, now = Date.now()): void {
  db.update(hosts).set({ status, lastSeenAt: now }).where(eq(hosts.id, id)).run();
}

/** Status changes alone must not pretend the host was just seen. */
export function setHostStatus(db: AppDatabase, id: string, status: HostStatus): void {
  db.update(hosts).set({ status }).where(eq(hosts.id, id)).run();
}

export function updateHostMetadata(
  db: AppDatabase,
  id: string,
  metadata: HostMetadata,
  now = Date.now(),
): void {
  db.update(hosts)
    .set({
      osName: metadata.os,
      kernel: metadata.kernel,
      arch: metadata.arch,
      cpuModel: metadata.cpuModel,
      cpuCores: metadata.cores,
      memTotal: metadata.memTotal,
      dockerVersion: metadata.dockerVersion || null,
      composeVersion: metadata.composeVersion || null,
      status: 'online',
      lastSeenAt: now,
    })
    .where(eq(hosts.id, id))
    .run();
}

export function createAgentHost(
  db: AppDatabase,
  input: {
    name?: string | null;
    metadata: HostMetadata;
    agentPublicKey: string;
    hostTokenHash: string;
    protocolVersion?: string;
  },
  now = Date.now(),
): HostRow {
  const id = newId();
  const name = input.name?.trim() || input.metadata.hostname || 'new-machine';
  db.insert(hosts)
    .values({
      id,
      name,
      kind: 'agent',
      status: 'online',
      hostTokenHash: input.hostTokenHash,
      agentPublicKey: input.agentPublicKey,
      protocolVersion: input.protocolVersion ?? '1',
      osName: input.metadata.os,
      kernel: input.metadata.kernel,
      arch: input.metadata.arch,
      cpuModel: input.metadata.cpuModel,
      cpuCores: input.metadata.cores,
      memTotal: input.metadata.memTotal,
      dockerVersion: input.metadata.dockerVersion || null,
      composeVersion: input.metadata.composeVersion || null,
      labels: '{}',
      maintenance: 0,
      lastSeenAt: now,
      createdAt: now,
    })
    .run();
  return getHost(db, id) as HostRow;
}

export function updateHostProfile(
  db: AppDatabase,
  id: string,
  input: { name?: string; labels?: Record<string, string> },
): HostRow | null {
  const existing = getHost(db, id);
  if (!existing) return null;
  db.update(hosts)
    .set({
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.labels !== undefined ? { labels: JSON.stringify(input.labels) } : {}),
    })
    .where(eq(hosts.id, id))
    .run();
  return getHost(db, id);
}

export function findHostByHostTokenHash(db: AppDatabase, hash: string): HostRow | null {
  return db.select().from(hosts).where(eq(hosts.hostTokenHash, hash)).get() ?? null;
}

export function setHostTokenHash(db: AppDatabase, id: string, hash: string | null): void {
  db.update(hosts).set({ hostTokenHash: hash }).where(eq(hosts.id, id)).run();
}

export function toHostSummary(host: HostRow, sample: MetricSample | null): HostSummary {
  const diskPct =
    sample && sample.disk.length > 0 ? Math.max(...sample.disk.map((disk) => disk.pct)) : null;

  return {
    id: host.id,
    name: host.name,
    kind: host.kind as HostSummary['kind'],
    status: host.status as HostStatus,
    lastSeenAt: host.lastSeenAt,
    metrics: sample
      ? {
          cpuPct: sample.cpu.pct,
          memUsed: sample.mem.used,
          memTotal: sample.mem.total,
          memPct: sample.mem.pct,
          diskPct,
          uptimeSec: sample.uptimeSec,
          unavailable: sample.unavailable ?? [],
        }
      : null,
  };
}

export function toHostDetail(host: HostRow): HostDetail {
  return {
    id: host.id,
    name: host.name,
    kind: host.kind as HostDetail['kind'],
    status: host.status as HostStatus,
    osName: host.osName,
    osVersion: host.osVersion,
    kernel: host.kernel,
    arch: host.arch,
    cpuModel: host.cpuModel,
    cpuCores: host.cpuCores,
    memTotal: host.memTotal,
    dockerVersion: host.dockerVersion,
    composeVersion: host.composeVersion,
    labels: parseLabels(host.labels),
    maintenance: host.maintenance === 1,
    lastSeenAt: host.lastSeenAt,
  };
}

function parseLabels(value: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return Object.fromEntries(
        Object.entries(parsed as Record<string, unknown>).map(([key, entry]) => [
          key,
          String(entry),
        ]),
      );
    }
  } catch {
    // A hand-edited row should not take the dashboard down.
  }
  return {};
}
