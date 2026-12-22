import { eq } from 'drizzle-orm';

import type { AppDatabase } from '../db/index.js';
import { apps } from '../db/schema.js';
import { createAppService, type AppService } from '../services/app-service.js';
import type { EventBus } from '../services/event-bus.js';
import type { GameService } from '../services/game-service.js';
import type { JobService } from '../services/job-service.js';
import type { MetricsService } from '../services/metrics-service.js';
import { startSampler, type Sampler } from '../services/sampler.js';
import type { StackService } from '../services/stack-service.js';
import type { AgentClient } from './types.js';

export type HostServices = {
  hostId: string;
  client: AgentClient;
  apps: AppService;
  stacks: StackService | null;
  /** Game servers are managed on the local host only for now. */
  games: GameService | null;
  sampler: Sampler | null;
  appSync: { stop(): void } | null;
  connected: boolean;
  stop(): void;
};

export type HostRegistry = {
  registerLocal(input: {
    hostId: string;
    client: AgentClient;
    apps: AppService;
    stacks: StackService;
    games: GameService;
  }): HostServices;
  registerRemote(input: {
    hostId: string;
    client: AgentClient;
    onError?: (error: unknown) => void;
  }): HostServices;
  disconnect(hostId: string): void;
  remove(hostId: string): void;
  get(hostId: string): HostServices | null;
  forApp(appId: string): HostServices | null;
  isConnected(hostId: string): boolean;
  close(): void;
};

export type HostRegistryOptions = {
  db: AppDatabase;
  metrics: MetricsService;
  events: EventBus;
  jobs?: JobService;
  stacksDir: string;
};

/**
 * One place that owns per-host services. Local and remote hosts both provide
 * an AgentClient, so features ask the registry for a host instead of asking
 * which kind of host it is.
 */
export function createHostRegistry(options: HostRegistryOptions): HostRegistry {
  const { db, metrics, events } = options;
  const entries = new Map<string, HostServices>();

  function stopEntry(entry: HostServices): void {
    entry.sampler?.stop();
    entry.appSync?.stop();
  }

  return {
    registerLocal(input) {
      const entry: HostServices = {
        hostId: input.hostId,
        client: input.client,
        apps: input.apps,
        stacks: input.stacks,
        games: input.games,
        sampler: null,
        appSync: null,
        connected: true,
        stop() {
          stopEntry(entry);
        },
      };
      entries.set(input.hostId, entry);
      return entry;
    },

    registerRemote(input) {
      const previous = entries.get(input.hostId);
      if (previous) {
        stopEntry(previous);
        entries.delete(input.hostId);
      }
      const appsService = createAppService({
        db,
        agent: input.client,
        hostId: input.hostId,
        stacksDir: options.stacksDir,
        events,
      });
      const sampler = startSampler({
        client: input.client,
        db,
        metrics,
        hostId: input.hostId,
        events,
        onError: (error) => input.onError?.(error),
        onSample: (sample) =>
          events.publish({ type: 'host.metrics', hostId: input.hostId, sample }),
      });
      const appSync = appsService.startSync(60_000, (error) => input.onError?.(error));
      const entry: HostServices = {
        hostId: input.hostId,
        client: input.client,
        apps: appsService,
        stacks: null,
        games: null,
        sampler,
        appSync,
        connected: true,
        stop() {
          stopEntry(entry);
        },
      };
      entries.set(input.hostId, entry);
      void sampler.collectNow();
      return entry;
    },

    disconnect(hostId) {
      const entry = entries.get(hostId);
      if (!entry) return;
      entry.connected = false;
      entry.sampler?.stop();
      entry.sampler = null;
      entry.appSync?.stop();
      entry.appSync = null;
    },

    remove(hostId) {
      const entry = entries.get(hostId);
      if (entry) {
        stopEntry(entry);
        entries.delete(hostId);
      }
    },

    get(hostId) {
      return entries.get(hostId) ?? null;
    },

    forApp(appId) {
      const row = db.select({ hostId: apps.hostId }).from(apps).where(eq(apps.id, appId)).get();
      if (!row) return null;
      return entries.get(row.hostId) ?? null;
    },

    isConnected(hostId) {
      return entries.get(hostId)?.connected === true;
    },

    close() {
      for (const entry of entries.values()) stopEntry(entry);
      // The local entry stays registered for the life of the process.
      for (const [id, entry] of [...entries.entries()]) {
        if (entry.stacks === null) entries.delete(id);
      }
    },
  };
}
