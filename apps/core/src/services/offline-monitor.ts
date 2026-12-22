import type { HostStatus } from '@hearth/shared';

import type { AppDatabase } from '../db/index.js';
import type { HostRegistry } from '../transport/registry.js';
import type { EventBus } from './event-bus.js';
import { listHosts, setHostStatus } from './host-service.js';

export const DEGRADED_AFTER_MS = 30_000;
export const OFFLINE_AFTER_MS = 90_000;

/**
 * A host stays online while samples are recent. Without one for 30 s it is
 * degraded (numbers are old, not gone); after 90 s it is offline.
 */
export function computeHostStatus(
  host: { status: string; lastSeenAt: number | null },
  connected: boolean,
  now = Date.now(),
): HostStatus {
  if (!connected) return 'offline';
  if (host.lastSeenAt === null) return host.status === 'unknown' ? 'unknown' : 'offline';
  const age = now - host.lastSeenAt;
  if (age > OFFLINE_AFTER_MS) return 'offline';
  if (age > DEGRADED_AFTER_MS) return 'degraded';
  if (host.status === 'offline' || host.status === 'degraded' || host.status === 'unknown') {
    return age <= DEGRADED_AFTER_MS ? 'online' : 'degraded';
  }
  return 'online';
}

export function setHostStatusWithEvent(
  db: AppDatabase,
  events: EventBus,
  hostId: string,
  status: HostStatus,
  lastSeenAt: number | null = null,
): void {
  setHostStatus(db, hostId, status);
  events.publish({ type: 'host.status', hostId, status, lastSeen: lastSeenAt ?? 0 });
}

export function markHostDisconnected(
  db: AppDatabase,
  events: EventBus,
  hostId: string,
  lastSeenAt: number | null,
): void {
  setHostStatusWithEvent(db, events, hostId, 'offline', lastSeenAt);
}

export type OfflineMonitor = { stop(): void; tick(now?: number): void };

export function startOfflineMonitor(options: {
  db: AppDatabase;
  events: EventBus;
  registry: HostRegistry;
  intervalMs?: number;
  now?: () => number;
}): OfflineMonitor {
  const now = options.now ?? Date.now;
  const tick = (at = now()): void => {
    for (const host of listHosts(options.db)) {
      const connected = options.registry.isConnected(host.id);
      const next = computeHostStatus(host, connected, at);
      if (next !== host.status) {
        setHostStatusWithEvent(options.db, options.events, host.id, next, host.lastSeenAt ?? 0);
      }
    }
  };
  const timer = setInterval(() => tick(), options.intervalMs ?? 5000);
  timer.unref?.();
  return {
    tick,
    stop() {
      clearInterval(timer);
    },
  };
}
