import { desc, lt } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';

import {
  alertRuleRequestSchema,
  createMonitorRequestSchema,
  createNotificationRequestSchema,
  updateMonitorRequestSchema,
  updateNotificationRequestSchema,
} from '@hearth/shared';

import { auditLog } from '../../db/schema.js';
import { AlertRuleNotFound } from '../../services/alert-service.js';
import { MonitorInvalid, MonitorNotFound } from '../../services/monitor-service.js';
import { NotificationInvalid, NotificationNotFound } from '../../services/notification-service.js';
import {
  StackBusy,
  StackInvalid,
  StackNotFound,
  StackReadonly,
} from '../../services/stack-service.js';
import { requireCsrf, requireUser } from '../auth.js';
import type { AppContext } from '../context.js';
import { ApiError, notFound, parseBody } from '../errors.js';

const RANGE_MS: Record<string, number> = { '1h': 3_600_000, '24h': 86_400_000, '7d': 604_800_000 };

function detailOf(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function rangeOf(value: string | undefined): number {
  return RANGE_MS[value ?? '24h'] ?? (RANGE_MS['24h'] as number);
}

function ops(ctx: AppContext) {
  if (!ctx.ops) {
    throw new ApiError(
      503,
      'OPS_UNAVAILABLE',
      'Monitors and notifications are not available on this machine.',
    );
  }
  return ctx.ops;
}

function monitorError(error: unknown): never {
  if (error instanceof MonitorNotFound) throw new ApiError(404, 'MONITOR_NOT_FOUND', error.message);
  if (error instanceof MonitorInvalid) throw new ApiError(422, 'MONITOR_INVALID', error.message);
  throw error;
}

function notificationError(error: unknown): never {
  if (error instanceof NotificationNotFound) {
    throw new ApiError(404, 'NOTIFICATION_NOT_FOUND', error.message);
  }
  if (error instanceof NotificationInvalid) {
    throw new ApiError(422, 'NOTIFICATION_INVALID', error.message);
  }
  throw error;
}

function stackError(error: unknown): never {
  if (error instanceof StackNotFound) throw new ApiError(404, 'STACK_NOT_FOUND', error.message);
  if (error instanceof StackBusy) throw new ApiError(409, 'STACK_BUSY', error.message);
  if (error instanceof StackReadonly) throw new ApiError(422, 'STACK_READONLY', error.message);
  if (error instanceof StackInvalid) {
    throw new ApiError(422, 'STACK_INVALID', error.message, error.detail);
  }
  throw error;
}

export function registerOpsRoutes(app: FastifyInstance, ctx: AppContext): void {
  // ---- monitors ----

  app.get('/api/v1/monitors', (request) => {
    requireUser(ctx.db, request, 'viewer');
    return ops(ctx).monitors.list();
  });

  app.post('/api/v1/monitors', async (request, reply) => {
    const user = requireUser(ctx.db, request, 'operator');
    requireCsrf(request);
    const body = parseBody(createMonitorRequestSchema, request.body);
    try {
      const created = ops(ctx).monitors.create(body, { userId: user.id, ip: request.ip });
      reply.code(201);
      return created;
    } catch (error) {
      monitorError(error);
    }
  });

  app.put<{ Params: { id: string } }>('/api/v1/monitors/:id', async (request) => {
    const user = requireUser(ctx.db, request, 'operator');
    requireCsrf(request);
    const body = parseBody(updateMonitorRequestSchema, request.body);
    try {
      return ops(ctx).monitors.update(request.params.id, body, {
        userId: user.id,
        ip: request.ip,
      });
    } catch (error) {
      monitorError(error);
    }
  });

  app.delete<{ Params: { id: string } }>('/api/v1/monitors/:id', async (request) => {
    const user = requireUser(ctx.db, request, 'operator');
    requireCsrf(request);
    try {
      ops(ctx).monitors.remove(request.params.id, { userId: user.id, ip: request.ip });
    } catch (error) {
      monitorError(error);
    }
    return { ok: true };
  });

  app.get<{ Params: { id: string }; Querystring: { range?: string } }>(
    '/api/v1/monitors/:id/events',
    (request) => {
      requireUser(ctx.db, request, 'viewer');
      try {
        return ops(ctx).monitors.events(request.params.id, rangeOf(request.query.range));
      } catch (error) {
        monitorError(error);
      }
    },
  );

  app.post<{ Params: { id: string } }>('/api/v1/monitors/:id/check', async (request) => {
    requireUser(ctx.db, request, 'operator');
    requireCsrf(request);
    try {
      await ops(ctx).monitors.check(request.params.id);
    } catch (error) {
      monitorError(error);
    }
    return { ok: true };
  });

  // ---- alert rules and active alerts ----

  app.get('/api/v1/alert-rules', (request) => {
    requireUser(ctx.db, request, 'viewer');
    return ops(ctx).alerts.listRules();
  });

  app.post('/api/v1/alert-rules', async (request, reply) => {
    const user = requireUser(ctx.db, request, 'admin');
    requireCsrf(request);
    const body = parseBody(alertRuleRequestSchema, request.body);
    const created = ops(ctx).alerts.createRule(
      {
        ...body,
        comparison: body.comparison ?? 'gt',
        forS: body.forS ?? 300,
        level: body.level ?? 'warning',
        enabled: body.enabled ?? true,
      },
      { userId: user.id, ip: request.ip },
    );
    reply.code(201);
    return created;
  });

  app.put<{ Params: { id: string } }>('/api/v1/alert-rules/:id', async (request) => {
    const user = requireUser(ctx.db, request, 'admin');
    requireCsrf(request);
    const body = parseBody(alertRuleRequestSchema.partial(), request.body);
    try {
      return ops(ctx).alerts.updateRule(request.params.id, body, {
        userId: user.id,
        ip: request.ip,
      });
    } catch (error) {
      if (error instanceof AlertRuleNotFound) {
        throw new ApiError(404, 'ALERT_RULE_NOT_FOUND', error.message);
      }
      throw error;
    }
  });

  app.delete<{ Params: { id: string } }>('/api/v1/alert-rules/:id', async (request) => {
    const user = requireUser(ctx.db, request, 'admin');
    requireCsrf(request);
    try {
      ops(ctx).alerts.removeRule(request.params.id, { userId: user.id, ip: request.ip });
    } catch (error) {
      if (error instanceof AlertRuleNotFound) {
        throw new ApiError(404, 'ALERT_RULE_NOT_FOUND', error.message);
      }
      throw error;
    }
    return { ok: true };
  });

  app.get('/api/v1/alerts/active', (request) => {
    requireUser(ctx.db, request, 'viewer');
    return ops(ctx).alerts.active();
  });

  // ---- notification channels ----

  app.get('/api/v1/notifications', (request) => {
    requireUser(ctx.db, request, 'admin');
    return ops(ctx).notifications.list();
  });

  app.post('/api/v1/notifications', async (request, reply) => {
    const user = requireUser(ctx.db, request, 'admin');
    requireCsrf(request);
    const body = parseBody(createNotificationRequestSchema, request.body);
    try {
      const created = ops(ctx).notifications.create(body, { userId: user.id, ip: request.ip });
      reply.code(201);
      return created;
    } catch (error) {
      notificationError(error);
    }
  });

  app.put<{ Params: { id: string } }>('/api/v1/notifications/:id', async (request) => {
    const user = requireUser(ctx.db, request, 'admin');
    requireCsrf(request);
    const body = parseBody(updateNotificationRequestSchema, request.body);
    try {
      return ops(ctx).notifications.update(request.params.id, body, {
        userId: user.id,
        ip: request.ip,
      });
    } catch (error) {
      notificationError(error);
    }
  });

  app.delete<{ Params: { id: string } }>('/api/v1/notifications/:id', async (request) => {
    const user = requireUser(ctx.db, request, 'admin');
    requireCsrf(request);
    try {
      ops(ctx).notifications.remove(request.params.id, { userId: user.id, ip: request.ip });
    } catch (error) {
      notificationError(error);
    }
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/v1/notifications/:id/test', async (request) => {
    const user = requireUser(ctx.db, request, 'admin');
    requireCsrf(request);
    try {
      return await ops(ctx).notifications.test(request.params.id, {
        userId: user.id,
        ip: request.ip,
      });
    } catch (error) {
      notificationError(error);
    }
  });

  // ---- updates and rollback ----

  app.get('/api/v1/updates', (request) => {
    requireUser(ctx.db, request, 'viewer');
    const update = ops(ctx).updates;
    return { ...update.summary(), all: update.checks() };
  });

  app.get<{ Params: { id: string } }>('/api/v1/stacks/:id/updates', (request) => {
    requireUser(ctx.db, request, 'viewer');
    const stackId = request.params.id;
    return {
      images: ops(ctx)
        .updates.checks()
        .filter((check) => check.stackId === stackId),
    };
  });

  app.post<{ Params: { id: string } }>('/api/v1/stacks/:id/check-updates', async (request) => {
    requireUser(ctx.db, request, 'operator');
    requireCsrf(request);
    const images = await ops(ctx).updates.checkStack(request.params.id);
    return { images };
  });

  app.get<{ Params: { id: string } }>('/api/v1/stacks/:id/rollbacks', (request) => {
    requireUser(ctx.db, request, 'admin');
    return ops(ctx).updates.rollbacks(request.params.id);
  });

  app.post<{ Params: { id: string } }>('/api/v1/stacks/:id/rollback', async (request) => {
    const user = requireUser(ctx.db, request, 'admin');
    requireCsrf(request);
    const stackId = request.params.id;
    const candidates = ops(ctx).updates.rollbacks(stackId);
    if (candidates.length === 0) {
      throw new ApiError(
        422,
        'NOTHING_TO_ROLL_BACK',
        'There is no earlier version to go back to, or the 24 hours are over.',
      );
    }
    for (const candidate of candidates) {
      await ctx.agent.tagImage(candidate.previousImageId, candidate.image);
    }
    try {
      const job = await ctx.stacks.action(stackId, 'up', { userId: user.id, ip: request.ip });
      return { jobId: job.id, rolledBack: candidates.length };
    } catch (error) {
      stackError(error);
    }
  });

  app.post<{ Params: { appId: string } }>('/api/v1/apps/:appId/update', async (request) => {
    const user = requireUser(ctx.db, request, 'operator');
    requireCsrf(request);
    const app = ctx.apps.find(request.params.appId);
    if (!app) throw notFound('That app is not here. It may have been removed.');
    if (!app.stackId || !app.composeService) {
      throw new ApiError(
        409,
        'APP_STANDALONE',
        'This app was not started from a Compose file, so Hearth cannot update it. Update it with the tool that made it.',
      );
    }
    ops(ctx).updates.rememberRollback(app.stackId);
    try {
      const job = await ctx.stacks.updateService(app.stackId, app.composeService, {
        userId: user.id,
        ip: request.ip,
      });
      return { jobId: job.id };
    } catch (error) {
      stackError(error);
    }
  });

  // ---- activity feed ----

  app.get<{ Querystring: { before?: string; limit?: string } }>('/api/v1/events', (request) => {
    requireUser(ctx.db, request, 'viewer');
    const requested = Number(request.query.limit ?? 50);
    const limit = Number.isFinite(requested)
      ? Math.min(200, Math.max(1, Math.trunc(requested)))
      : 50;
    const before = Number(request.query.before ?? Date.now() + 1);
    const rows = ctx.db
      .select()
      .from(auditLog)
      .where(lt(auditLog.ts, Number.isFinite(before) ? before : Date.now() + 1))
      .orderBy(desc(auditLog.ts))
      .limit(limit)
      .all();
    return {
      events: rows.map((row) => ({
        id: row.id,
        ts: row.ts,
        action: row.action,
        target: row.target,
        detail: detailOf(row.detail),
        ip: row.ip,
      })),
      next: rows.length === limit ? (rows[rows.length - 1]?.ts ?? null) : null,
    };
  });
}
