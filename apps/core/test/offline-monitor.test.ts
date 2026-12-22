import { describe, expect, it } from 'vitest';

import { hosts } from '../src/db/schema.js';
import { eq } from 'drizzle-orm';
import {
  DEGRADED_AFTER_MS,
  OFFLINE_AFTER_MS,
  computeHostStatus,
  startOfflineMonitor,
} from '../src/services/offline-monitor.js';
import { createRpcConnection } from '../src/transport/rpc.js';
import { createRemoteAgentClient } from '../src/transport/remote.js';
import { makeContext } from './helpers.js';

describe('offline detection', () => {
  it('turns degraded after 30 s without a sample and offline after 90 s', () => {
    const started = 1_000_000;
    const host = { status: 'online', lastSeenAt: started };
    expect(computeHostStatus(host, true, started)).toBe('online');
    expect(computeHostStatus(host, true, started + DEGRADED_AFTER_MS - 1)).toBe('online');
    expect(computeHostStatus(host, true, started + DEGRADED_AFTER_MS + 1)).toBe('degraded');
    expect(computeHostStatus(host, true, started + OFFLINE_AFTER_MS + 1)).toBe('offline');
    expect(computeHostStatus(host, false, started)).toBe('offline');
  });

  it('emits a host.status event for each transition once', () => {
    const { ctx, db } = makeContext();
    const started = 1_000_000;
    db.update(hosts)
      .set({ status: 'online', lastSeenAt: started })
      .where(eq(hosts.id, 'local'))
      .run();
    const events: { status: string; lastSeen: number }[] = [];
    ctx.events.subscribe(null, (event) => {
      if (event.type === 'host.status') {
        events.push({ status: event.status, lastSeen: event.lastSeen });
      }
    });
    const monitor = startOfflineMonitor({
      db,
      events: ctx.events,
      registry: ctx.registry,
      intervalMs: 60_000,
    });
    try {
      monitor.tick(started + DEGRADED_AFTER_MS + 1);
      monitor.tick(started + DEGRADED_AFTER_MS + 2);
      monitor.tick(started + OFFLINE_AFTER_MS + 1);
      monitor.tick(started + OFFLINE_AFTER_MS + 2);
    } finally {
      monitor.stop();
    }
    expect(events).toEqual([
      { status: 'degraded', lastSeen: started },
      { status: 'offline', lastSeen: started },
    ]);
  });

  it('a disconnected remote host reads as not connected', () => {
    const { ctx } = makeContext();
    const rpc = createRpcConnection({ sendText() {}, sendBinary() {} });
    ctx.registry.registerRemote({ hostId: 'node1', client: createRemoteAgentClient(rpc) });
    expect(ctx.registry.isConnected('node1')).toBe(true);

    // What the hub does when the agent socket closes.
    rpc.close('agent socket closed');
    ctx.registry.disconnect('node1');

    expect(ctx.registry.isConnected('node1')).toBe(false);
  });
});
