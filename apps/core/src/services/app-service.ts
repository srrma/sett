import { and, eq, inArray } from 'drizzle-orm';

import type {
  AppDetail,
  AppHealth,
  AppLimits,
  AppLogs,
  AppPort,
  AppState,
  AppStats,
  AppStatsNow,
  AppSummary,
  MetricRange,
} from '@hearth/shared';

import type { AppDatabase } from '../db/index.js';
import { apps, stacks } from '../db/schema.js';
import { newId } from '../ids.js';
import type { AgentClient } from '../transport/types.js';
import { writeAudit } from './audit-service.js';
import type { EventBus } from './event-bus.js';

type AppRow = typeof apps.$inferSelect;
type StackRow = typeof stacks.$inferSelect;

export type AppAction = 'start' | 'stop' | 'restart' | 'pause' | 'unpause' | 'remove';

export type ActOptions = {
  timeoutSeconds?: number;
  force?: boolean;
  userId?: string;
  ip?: string;
};

export type AppListOptions = {
  state?: 'all' | 'running';
  group?: 'stack' | 'none';
  withStats?: boolean;
};

export type AppService = {
  sync(): Promise<void>;
  list(options?: AppListOptions): AppSummary[];
  find(id: string): AppSummary | null;
  detail(id: string): Promise<AppDetail>;
  act(id: string, action: AppAction, options?: ActOptions): Promise<AppSummary>;
  logs(id: string, tail?: number): Promise<AppLogs>;
  stats(id: string, range: MetricRange): Promise<AppStats>;
  startSync(intervalMs: number, onError?: (error: unknown) => void): { stop(): void };
};

const STAT_BUCKET_MS = 5 * 60 * 1000;
const STAT_KEEP_MS = 24 * 60 * 60 * 1000;

export function createAppService(options: {
  db: AppDatabase;
  agent: AgentClient;
  hostId: string;
  stacksDir: string;
  events?: EventBus;
}): AppService {
  const { db, agent, hostId, stacksDir, events } = options;
  const recentStats = new Map<string, AppStatsNow[]>();
  const busy = new Set<string>();

  function stackRows(): Map<string, StackRow> {
    return new Map(
      db
        .select()
        .from(stacks)
        .where(eq(stacks.hostId, hostId))
        .all()
        .map((row) => [row.id, row]),
    );
  }

  function toSummary(
    row: AppRow,
    stackById: Map<string, StackRow>,
    withStats: boolean,
  ): AppSummary {
    const stack = row.stackId ? stackById.get(row.stackId) : undefined;
    return {
      id: row.id,
      hostId: row.hostId,
      name: row.name,
      displayName: row.displayName,
      image: row.image,
      imageDigest: row.imageDigest,
      state: row.state as AppState,
      health: (row.health ?? 'none') as AppHealth,
      exitCode: row.exitCode,
      ports: parseJson<AppPort[]>(row.portsJson, []),
      stackId: row.stackId,
      stackName: stack?.name ?? null,
      stackManaged: stack ? stack.managed === 1 : null,
      composeService: composeServiceOf(row),
      limits: parseJson<AppLimits>(row.limitsJson, {
        nanoCpus: null,
        memory: null,
        memorySwap: null,
        pidsLimit: null,
      }),
      createdAt: row.createdAt,
      startedAt: row.startedAt,
      updatedAt: row.updatedAt,
      ...(withStats ? { stats: latestStat(row) } : {}),
    };
  }

  /** A stopped container has no current usage; the last sample is history, not "now". */
  function latestStat(
    row: AppRow,
  ): { cpuPct: number; memUsed: number; memLimit: number | null } | null {
    if (row.state !== 'running') return null;
    const samples = recentStats.get(row.id);
    const last = samples?.[samples.length - 1];
    return last ? { cpuPct: last.cpuPct, memUsed: last.memUsed, memLimit: last.memLimit } : null;
  }

  // A slow Docker call must not stack syncs on top of each other: a second
  // caller waits for the one already running.
  let stopped = false;
  let inFlight: Promise<void> | null = null;
  function sync(): Promise<void> {
    inFlight ??= runSync().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  async function runSync(): Promise<void> {
    if (stopped) return;
    const containers = await agent.listApps();
    // Shutdown may have begun while Docker was answering; the database closes
    // next, so no write may start after that.
    if (stopped) return;
    const now = Date.now();
    const existingStacks = db.select().from(stacks).where(eq(stacks.hostId, hostId)).all();
    const byName = new Map(existingStacks.map((row) => [row.name, row]));

    // A compose label is the only reliable way back from a container to its
    // stack; containers without one stay standalone.
    const stackIdByName = new Map<string, string>();
    for (const container of containers) {
      const name = container.labels['com.docker.compose.project'];
      if (!name) continue;
      const dir = container.labels['com.docker.compose.project.working_dir'] ?? '';
      let row = byName.get(name);
      if (!row) {
        const inside = dir.length > 0 && (dir === stacksDir || dir.startsWith(`${stacksDir}/`));
        row = {
          id: newId(),
          hostId,
          name,
          path: dir,
          composeFile: 'compose.yaml',
          envFile: null,
          source: inside ? 'hearth' : 'imported',
          managed: inside ? 1 : 0,
          createdAt: now,
          updatedAt: now,
        };
        db.insert(stacks).values(row).run();
        byName.set(name, row);
      }
      stackIdByName.set(container.id, row.id);
    }

    const previous = new Map(
      db
        .select()
        .from(apps)
        .where(eq(apps.hostId, hostId))
        .all()
        .map((row) => [
          row.id,
          { state: row.state, health: row.health ?? 'none', stackId: row.stackId },
        ]),
    );
    const vanished: AppRow[] = [];
    const currentIds = new Set(
      db
        .select({ id: apps.id })
        .from(apps)
        .where(eq(apps.hostId, hostId))
        .all()
        .map((r) => r.id),
    );

    db.transaction((tx) => {
      for (const container of containers) {
        currentIds.delete(container.id);
        const values = {
          id: container.id,
          hostId,
          stackId: stackIdByName.get(container.id) ?? null,
          name: container.name,
          image: container.image,
          imageDigest: container.imageDigest,
          state: container.state,
          health: container.health,
          exitCode: container.exitCode,
          portsJson: JSON.stringify(container.ports),
          labelsJson: JSON.stringify(container.labels),
          limitsJson: JSON.stringify({
            nanoCpus: null,
            memory: null,
            memorySwap: null,
            pidsLimit: null,
          }),
          createdAt: container.createdAt,
          startedAt: container.startedAt,
          updatedAt: now,
        };
        tx.insert(apps)
          .values(values)
          .onConflictDoUpdate({
            target: apps.id,
            set: {
              stackId: values.stackId,
              name: values.name,
              image: values.image,
              imageDigest: values.imageDigest,
              state: values.state,
              health: values.health,
              exitCode: values.exitCode,
              startedAt: values.startedAt,
              portsJson: values.portsJson,
              labelsJson: values.labelsJson,
              updatedAt: values.updatedAt,
            },
          })
          .run();
      }

      for (const id of currentIds) {
        const row = db.select().from(apps).where(eq(apps.id, id)).get();
        if (row) vanished.push(row);
      }
      if (currentIds.size > 0) {
        tx.delete(apps)
          .where(and(eq(apps.hostId, hostId), inArray(apps.id, [...currentIds])))
          .run();
      }
    });

    const affectedStacks = new Set<string>();
    for (const container of containers) {
      const before = previous.get(container.id);
      const stackId = stackIdByName.get(container.id) ?? null;
      if (!before || before.state !== container.state || before.health !== container.health) {
        events?.publish({
          type: 'app.state',
          hostId,
          appId: container.id,
          state: container.state,
          health: container.health,
        });
        if (stackId) affectedStacks.add(stackId);
      }
    }
    for (const row of vanished) {
      if (row.stackId) affectedStacks.add(row.stackId);
    }
    for (const stackId of affectedStacks) {
      const children = db.select().from(apps).where(eq(apps.stackId, stackId)).all();
      events?.publish({
        type: 'stack.state',
        stackId,
        running: children.filter((child) => child.state === 'running').length,
        total: children.length,
      });
    }

    const liveNames = new Set(containers.map((container) => container.name));
    for (const row of vanished) {
      recentStats.delete(row.id);
      writeAudit(db, {
        hostId,
        // The same name with a new id is a recreate (a compose `up` after an
        // image pull), not a removal.
        action: liveNames.has(row.name) ? 'app.recreated' : 'app.vanished',
        target: row.name,
        detail: { appId: row.id, image: row.image },
      });
    }

    // An imported stack with nothing left in it is gone. A stack Hearth owns
    // keeps its directory and row until the user deletes it.
    const liveStackIds = new Set(
      db
        .select({ stackId: apps.stackId })
        .from(apps)
        .where(eq(apps.hostId, hostId))
        .all()
        .map((row) => row.stackId)
        .filter((id): id is string => id !== null),
    );
    for (const row of byName.values()) {
      if (!liveStackIds.has(row.id) && row.managed === 0) {
        db.delete(stacks).where(eq(stacks.id, row.id)).run();
      }
    }

    // Container stats are a sample of the last 24 h, kept in memory. The page
    // reads "current" from it; the 5-minute rollup table arrives with the
    // history job.
    for (const container of containers) {
      if (stopped) return;
      if (container.state !== 'running') continue;
      try {
        const sample = await agent.appStats(container.id);
        const kept = recentStats.get(container.id) ?? [];
        kept.push(sample);
        recentStats.set(
          container.id,
          kept.filter((entry) => entry.ts >= now - STAT_KEEP_MS),
        );
      } catch {
        // A container can exit between the list and the stats call.
      }
    }
  }

  return {
    sync,

    list(listOptions = {}) {
      const stackById = stackRows();
      const withStats = listOptions.withStats === true;
      let rows = db.select().from(apps).where(eq(apps.hostId, hostId)).all();
      if (listOptions.state === 'running') rows = rows.filter((row) => row.state === 'running');
      if (listOptions.group === 'none') rows = rows.filter((row) => row.stackId === null);
      if (listOptions.group === 'stack') rows = rows.filter((row) => row.stackId !== null);
      return rows
        .map((row) => toSummary(row, stackById, withStats))
        .sort((a, b) => (a.stackName ?? a.name).localeCompare(b.stackName ?? b.name));
    },

    find(id) {
      const row = db.select().from(apps).where(eq(apps.id, id)).get();
      return row ? toSummary(row, stackRows(), false) : null;
    },

    async detail(id) {
      const row = requireRow(id);
      const inspected = await agent.inspectApp(id);
      const stackById = stackRows();
      const summary = toSummary(
        {
          ...row,
          state: inspected.state,
          health: inspected.health,
          exitCode: inspected.exitCode,
          startedAt: inspected.startedAt,
          imageDigest: inspected.imageDigest,
          portsJson: JSON.stringify(inspected.ports),
        },
        stackById,
        false,
      );
      return { ...summary, limits: inspected.limits, env: inspected.env, mounts: inspected.mounts };
    },

    async act(id, action, actOptions = {}) {
      const row = requireRow(id);
      if (busy.has(id)) {
        throw busyError('That app is already doing something. Wait a moment.');
      }
      busy.add(id);
      try {
        const stack = row.stackId
          ? db.select().from(stacks).where(eq(stacks.id, row.stackId)).get()
          : undefined;
        assertAllowed(row, action, actOptions.force === true, stack?.managed === 1);
        const timeout = actOptions.timeoutSeconds ?? 10;

        if (action === 'remove') {
          await agent.removeApp(id, actOptions.force === true);
          recentStats.delete(id);
          db.delete(apps).where(eq(apps.id, id)).run();
          audit(row, 'app.remove', actOptions, { image: row.image });
          return toSummary(row, stackRows(), false);
        }

        try {
          if (action === 'start') await agent.startApp(id);
          if (action === 'stop') await agent.stopApp(id, timeout);
          if (action === 'restart') await agent.restartApp(id, timeout);
          if (action === 'pause') await agent.pauseApp(id);
          if (action === 'unpause') await agent.unpauseApp(id);
        } catch (error) {
          // Docker answers 304 when the container is already in the requested
          // state. The cache was stale, not the request; the inspect below
          // records what is actually true.
          const status = (error as { statusCode?: unknown } | null)?.statusCode;
          if (status !== 304) throw error;
        }

        const inspected = await agent.inspectApp(id).catch(() => null);
        const state = inspected?.state ?? expectedState(action, row.state as AppState);
        const health = inspected?.health ?? (row.health as AppHealth | null) ?? 'none';
        db.update(apps)
          .set({
            state,
            health,
            exitCode: inspected?.exitCode ?? row.exitCode,
            updatedAt: Date.now(),
          })
          .where(eq(apps.id, id))
          .run();
        audit(row, `app.${action}`, actOptions, { image: row.image });
        events?.publish({
          type: 'app.state',
          hostId: row.hostId,
          appId: row.id,
          state,
          health,
        });
        return toSummary({ ...row, state, health }, stackRows(), true);
      } finally {
        busy.delete(id);
      }
    },

    async logs(id, tail) {
      requireRow(id);
      return { lines: await agent.appLogs(id, { tail }) };
    },

    async stats(id, range) {
      const row = requireRow(id);
      if (row.state === 'running') {
        const fresh = await agent.appStats(id).catch(() => null);
        if (fresh) {
          const kept = recentStats.get(id) ?? [];
          kept.push(fresh);
          recentStats.set(
            id,
            kept.filter((entry) => entry.ts >= Date.now() - STAT_KEEP_MS),
          );
        }
      }
      // The bucket cache keeps a day for a future range picker; this route
      // promises the last hour, so older samples stay out of the answer.
      const windowStart = Date.now() - 60 * 60 * 1000;
      const samples = (recentStats.get(id) ?? []).filter((entry) => entry.ts >= windowStart);
      const buckets = new Map<number, AppStatsNow[]>();
      for (const sample of samples) {
        const bucket = Math.floor(sample.ts / STAT_BUCKET_MS) * STAT_BUCKET_MS;
        const list = buckets.get(bucket) ?? [];
        list.push(sample);
        buckets.set(bucket, list);
      }
      const points = [...buckets.entries()]
        .sort(([a], [b]) => a - b)
        .map(([ts, list]) => ({
          ts,
          cpuPctAvg: round(average(list.map((entry) => entry.cpuPct))),
          cpuPctMax: round(Math.max(...list.map((entry) => entry.cpuPct))),
          memUsedAvg: Math.round(average(list.map((entry) => entry.memUsed))),
          memUsedMax: Math.max(...list.map((entry) => entry.memUsed)),
        }));
      return {
        range,
        step: STAT_BUCKET_MS / 1000,
        current: row.state === 'running' ? (samples[samples.length - 1] ?? null) : null,
        points,
      };
    },

    startSync(intervalMs, onError) {
      void sync().catch((error) => onError?.(error));
      const timer = setInterval(() => {
        void sync().catch((error) => onError?.(error));
      }, intervalMs);
      timer.unref?.();
      return {
        stop() {
          stopped = true;
          clearInterval(timer);
        },
      };
    },
  };

  function requireRow(id: string): AppRow {
    const row = db.select().from(apps).where(eq(apps.id, id)).get();
    if (!row) {
      throw new AppNotFound('Hearth does not know that app. It may have been removed.');
    }
    return row;
  }

  function audit(
    row: AppRow,
    action: string,
    actOptions: ActOptions,
    detail: Record<string, unknown>,
  ): void {
    writeAudit(db, {
      userId: actOptions.userId,
      hostId: row.hostId,
      action,
      target: row.name,
      detail: { appId: row.id, ...detail },
      ip: actOptions.ip,
    });
  }

  function assertAllowed(
    row: AppRow,
    action: AppAction,
    force: boolean,
    stackManaged: boolean,
  ): void {
    const state = row.state as AppState;
    if (action === 'start' && state === 'paused') {
      throw appConflict('APP_ALREADY_RUNNING', `${row.name} is paused. Unpause it instead.`);
    }
    if (action === 'start' && (state === 'running' || state === 'restarting')) {
      throw appConflict('APP_ALREADY_RUNNING', `${row.name} is already running.`);
    }
    if (action === 'stop' && (state === 'exited' || state === 'dead' || state === 'created')) {
      throw appConflict('APP_NOT_RUNNING', `${row.name} is not running.`);
    }
    if (action === 'pause') {
      if (state === 'paused')
        throw appConflict('APP_ALREADY_PAUSED', `${row.name} is already paused.`);
      if (state !== 'running') throw appConflict('APP_NOT_RUNNING', `${row.name} is not running.`);
    }
    if (action === 'unpause' && state !== 'paused') {
      throw appConflict('APP_NOT_PAUSED', `${row.name} is not paused.`);
    }
    if (action === 'remove') {
      if (stackManaged && !force) {
        throw appConflict(
          'APP_IN_STACK',
          `${row.name} belongs to a stack. Remove the stack, or force it.`,
        );
      }
      if ((state === 'running' || state === 'paused') && !force) {
        throw appConflict('APP_ALREADY_RUNNING', `Stop ${row.name} before removing it.`);
      }
    }
  }
}

/** Deliberately outside the service so routes can map it without importing drizzle. */
export class AppNotFound extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AppNotFound';
  }
}

export type AppConflict = Error & { code: string };

function appConflict(code: string, message: string): AppConflict {
  const error = new Error(message) as AppConflict;
  error.code = code;
  return error;
}

function busyError(message: string): AppConflict {
  return appConflict('APP_BUSY', message);
}

function expectedState(action: AppAction, state: AppState): AppState {
  if (action === 'start' || action === 'restart') return 'running';
  if (action === 'stop') return 'exited';
  if (action === 'pause') return 'paused';
  if (action === 'unpause') return 'running';
  return state;
}

/** The Compose service name from Docker's own labels; null for a lone container. */
function composeServiceOf(row: AppRow): string | null {
  try {
    const labels = JSON.parse(row.labelsJson ?? '{}') as Record<string, string>;
    return labels['com.docker.compose.service'] ?? null;
  } catch {
    return null;
  }
}

function parseJson<T>(value: string | null, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function average(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}
