import { execFile } from 'node:child_process';
import { Socket } from 'node:net';
import { promisify } from 'node:util';
import { and, desc, eq, gte } from 'drizzle-orm';

import type {
  CreateMonitorRequest,
  Monitor,
  MonitorEvent,
  MonitorKind,
  UpdateMonitorRequest,
} from '@hearth/shared';

import type { AppDatabase } from '../db/index.js';
import { apps, monitorEvents, monitors } from '../db/schema.js';
import { newId } from '../ids.js';
import { writeAudit } from './audit-service.js';
import type { NotificationService } from './notification-service.js';
import type { AgentClient } from '../transport/types.js';

export type MonitorMeta = { userId?: string; ip?: string };

export type ProbeResult = { ok: boolean; latencyMs: number; message?: string };

export type MonitorService = {
  list(): Monitor[];
  find(id: string): Monitor;
  create(input: CreateMonitorRequest, meta?: MonitorMeta): Monitor;
  update(id: string, input: UpdateMonitorRequest, meta?: MonitorMeta): Monitor;
  remove(id: string, meta?: MonitorMeta): void;
  events(id: string, rangeMs: number): MonitorEvent[];
  /** Check one monitor now and apply the flap damping. */
  check(id: string): Promise<void>;
  start(intervalMs?: number): { stop(): void };
};

export class MonitorNotFound extends Error {
  constructor() {
    super('That monitor is not here. It may have been removed.');
    this.name = 'MonitorNotFound';
  }
}

export class MonitorInvalid extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MonitorInvalid';
  }
}

/** Two failures make it down, two successes make it up again. */
export const FLAP_COUNT = 2;

export type ProbeOptions = {
  agent?: AgentClient;
  timeoutMs?: number;
};

export async function probe(
  kind: MonitorKind,
  target: string,
  options: ProbeOptions = {},
): Promise<ProbeResult> {
  const timeoutMs = options.timeoutMs ?? 5000;
  const started = Date.now();
  if (kind === 'http') {
    try {
      const response = await fetch(target, {
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      });
      // The body is not wanted, only the answer.
      await response.body?.cancel().catch(() => undefined);
      const ok = response.status >= 200 && response.status < 400;
      return {
        ok,
        latencyMs: Date.now() - started,
        ...(ok ? {} : { message: `The page answered ${response.status}.` }),
      };
    } catch (error) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        message: error instanceof Error ? error.message : 'The page did not answer.',
      };
    }
  }
  if (kind === 'tcp') {
    const [host, rawPort] = target.split(':');
    const port = Number(rawPort);
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, latencyMs: 0, message: 'The address must be host:port.' };
    }
    return new Promise<ProbeResult>((resolve) => {
      const socket = new Socket();
      const done = (result: ProbeResult): void => {
        socket.destroy();
        resolve(result);
      };
      socket.setTimeout(timeoutMs);
      socket.once('connect', () => done({ ok: true, latencyMs: Date.now() - started }));
      socket.once('timeout', () =>
        done({ ok: false, latencyMs: Date.now() - started, message: 'The connection timed out.' }),
      );
      socket.once('error', (error: Error) =>
        done({ ok: false, latencyMs: Date.now() - started, message: error.message }),
      );
      socket.connect(port, host);
    });
  }
  if (kind === 'ping') {
    // ping is the one probe the platform does not put in Node; the flags
    // differ between GNU ping (Linux) and BSD ping (macOS).
    const args =
      process.platform === 'darwin'
        ? ['-c', '1', '-W', String(Math.max(1, Math.round(timeoutMs)))]
        : ['-c', '1', '-W', String(Math.max(1, Math.round(timeoutMs / 1000)))];
    try {
      // An argument array, never a shell string.
      await promisify(execFile)('ping', [...args, target], { timeout: timeoutMs + 2000 });
      return { ok: true, latencyMs: Date.now() - started };
    } catch (error) {
      const detail = error as { stderr?: string; message?: string };
      return {
        ok: false,
        latencyMs: Date.now() - started,
        message: detail.stderr?.trim() || detail.message || 'The machine did not answer.',
      };
    }
  }
  // docker: the target is an app id, and "up" means its container runs.
  if (!options.agent) {
    return { ok: false, latencyMs: 0, message: 'The machine is not reachable.' };
  }
  try {
    const detail = await options.agent.inspectApp(target);
    return {
      ok: detail.state === 'running',
      latencyMs: Date.now() - started,
      ...(detail.state === 'running' ? {} : { message: `The app is ${detail.state}.` }),
    };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      message: error instanceof Error ? error.message : 'The app is not there.',
    };
  }
}

function toWire(row: typeof monitors.$inferSelect): Monitor {
  return {
    id: row.id,
    hostId: row.hostId,
    name: row.name,
    kind: row.kind as MonitorKind,
    target: row.target,
    intervalS: row.intervalS,
    retries: row.retries,
    timeoutMs: row.timeoutMs,
    enabled: row.enabled === 1,
    status: row.status as Monitor['status'],
    latencyMs: row.latencyMs,
    lastCheckedAt: row.lastCheckedAt,
    lastError: row.lastError,
    createdAt: row.createdAt,
  };
}

export function createMonitorService(options: {
  db: AppDatabase;
  hostId: string;
  agent: AgentClient;
  notifications?: NotificationService;
  now?: () => number;
  /** Tests swap the probe; production uses the real network. */
  probe?: (kind: MonitorKind, target: string, timeoutMs: number) => Promise<ProbeResult>;
}): MonitorService {
  const { db } = options;
  const now = options.now ?? Date.now;
  const busy = new Set<string>();
  const runProbe =
    options.probe ??
    ((kind: MonitorKind, target: string, timeoutMs: number) =>
      probe(kind, target, { agent: options.agent, timeoutMs }));

  function rowOf(id: string) {
    const row = db.select().from(monitors).where(eq(monitors.id, id)).get();
    if (!row) throw new MonitorNotFound();
    return row;
  }

  function validateTarget(kind: MonitorKind, target: string): void {
    if (kind === 'http') {
      try {
        const url = new URL(target);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('scheme');
      } catch {
        throw new MonitorInvalid(
          'A web check needs a full address starting with http:// or https://.',
        );
      }
      return;
    }
    if (kind === 'tcp') {
      const [host, port] = target.split(':');
      if (!host || !Number.isInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535) {
        throw new MonitorInvalid('A port check needs host:port, for example 192.168.1.20:8080.');
      }
      return;
    }
    if (kind === 'ping') {
      if (!/^[A-Za-z0-9._-]+$/.test(target)) {
        throw new MonitorInvalid('A ping check takes one machine name or address.');
      }
      return;
    }
    const app = db.select({ id: apps.id }).from(apps).where(eq(apps.id, target)).get();
    if (!app) throw new MonitorInvalid('Choose an app that is on this machine.');
  }

  async function applyResult(
    row: typeof monitors.$inferSelect,
    result: ProbeResult,
  ): Promise<void> {
    const checkedAt = now();
    const failures = result.ok ? 0 : row.consecutiveFailures + 1;
    const successes = result.ok ? row.consecutiveSuccesses + 1 : 0;
    let status = row.status as Monitor['status'];
    if (result.ok) {
      if (status !== 'up' && successes >= FLAP_COUNT) status = 'up';
    } else if (failures >= Math.max(1, row.retries)) {
      status = 'down';
    }
    db.update(monitors)
      .set({
        status,
        consecutiveFailures: failures,
        consecutiveSuccesses: successes,
        latencyMs: result.ok ? result.latencyMs : row.latencyMs,
        lastCheckedAt: checkedAt,
        lastError: result.ok ? null : (result.message ?? 'The check failed.'),
      })
      .where(eq(monitors.id, row.id))
      .run();
    db.insert(monitorEvents)
      .values({
        id: newId(),
        monitorId: row.id,
        ts: checkedAt,
        status: result.ok ? 'up' : 'down',
        latencyMs: result.latencyMs,
        message: result.message ?? null,
      })
      .run();

    // Tell someone only when the answer changed, never once per check.
    // "Back up" is for something that was down; the first good answer of a
    // new check is not a recovery.
    const wasDown = row.status === 'down';
    const recovered = status === 'up' && wasDown;
    if (status === 'down' && row.status !== 'down') {
      await options.notifications
        ?.send({
          level: 'critical',
          title: `${row.name} is down`,
          body: `${row.name} stopped answering: ${result.message ?? 'the check failed'}.`,
        })
        .catch(() => undefined);
    } else if (recovered) {
      await options.notifications
        ?.send({
          level: 'info',
          title: `${row.name} is back up`,
          body: `${row.name} answers again (${result.latencyMs} ms).`,
        })
        .catch(() => undefined);
    }
  }

  const service: MonitorService = {
    list() {
      return db.select().from(monitors).all().map(toWire);
    },

    find(id) {
      return toWire(rowOf(id));
    },

    create(input, meta = {}) {
      validateTarget(input.kind, input.target);
      const id = newId();
      const createdAt = now();
      db.insert(monitors)
        .values({
          id,
          hostId: options.hostId,
          name: input.name,
          kind: input.kind,
          target: input.target,
          intervalS: input.intervalS ?? 60,
          retries: input.retries ?? 2,
          timeoutMs: input.timeoutMs ?? 5000,
          enabled: 1,
          status: 'unknown',
          consecutiveFailures: 0,
          consecutiveSuccesses: 0,
          createdAt,
        })
        .run();
      writeAudit(db, {
        userId: meta.userId,
        hostId: options.hostId,
        action: 'monitor.create',
        target: input.name,
        detail: { monitorId: id, kind: input.kind, target: input.target },
        ip: meta.ip,
      });
      return toWire(rowOf(id));
    },

    update(id, input, meta = {}) {
      const row = rowOf(id);
      const kind = (input.kind ?? row.kind) as MonitorKind;
      const target = input.target ?? row.target;
      if (input.kind !== undefined || input.target !== undefined) validateTarget(kind, target);
      db.update(monitors)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.kind !== undefined ? { kind: input.kind } : {}),
          ...(input.target !== undefined ? { target: input.target } : {}),
          ...(input.intervalS !== undefined ? { intervalS: input.intervalS } : {}),
          ...(input.retries !== undefined ? { retries: input.retries } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          ...(input.enabled !== undefined ? { enabled: input.enabled ? 1 : 0 } : {}),
        })
        .where(eq(monitors.id, id))
        .run();
      writeAudit(db, {
        userId: meta.userId,
        hostId: options.hostId,
        action: 'monitor.update',
        target: input.name ?? row.name,
        detail: { monitorId: id },
        ip: meta.ip,
      });
      return toWire(rowOf(id));
    },

    remove(id, meta = {}) {
      const row = rowOf(id);
      db.delete(monitors).where(eq(monitors.id, id)).run();
      writeAudit(db, {
        userId: meta.userId,
        hostId: options.hostId,
        action: 'monitor.remove',
        target: row.name,
        detail: { monitorId: id },
        ip: meta.ip,
      });
    },

    events(id, rangeMs) {
      rowOf(id);
      return db
        .select()
        .from(monitorEvents)
        .where(and(eq(monitorEvents.monitorId, id), gte(monitorEvents.ts, now() - rangeMs)))
        .orderBy(desc(monitorEvents.ts))
        .limit(2000)
        .all()
        .map((row) => ({
          id: row.id,
          monitorId: row.monitorId,
          ts: row.ts,
          status: row.status as MonitorEvent['status'],
          latencyMs: row.latencyMs,
          message: row.message,
        }));
    },

    async check(id) {
      if (busy.has(id)) return;
      busy.add(id);
      try {
        const row = rowOf(id);
        if (row.enabled !== 1) return;
        const result = await runProbe(row.kind as MonitorKind, row.target, row.timeoutMs);
        await applyResult(row, result);
      } finally {
        busy.delete(id);
      }
    },

    start(intervalMs = 15_000) {
      const timer = setInterval(() => {
        const at = now();
        for (const row of db.select().from(monitors).all()) {
          if (row.enabled !== 1) continue;
          if (row.lastCheckedAt !== null && at - row.lastCheckedAt < row.intervalS * 1000) continue;
          void service.check(row.id).catch(() => undefined);
        }
      }, intervalMs);
      timer.unref?.();
      return { stop: () => clearInterval(timer) };
    },
  };
  return service;
}
