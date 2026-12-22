import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';

import { metricRangeSchema, pairingRequestSchema, updateHostRequestSchema } from '@hearth/shared';

import { apps, hosts, metricSamples, stacks as stacksTable } from '../../db/schema.js';
import {
  LOCAL_HOST_ID,
  getHost,
  listHosts,
  toHostDetail,
  toHostSummary,
  updateHostProfile,
  type HostRow,
} from '../../services/host-service.js';
import {
  buildInstallCommand,
  createPairingToken,
  safeOrigin,
} from '../../services/pairing-service.js';
import { writeAudit } from '../../services/audit-service.js';
import { requireCsrf, requireUser } from '../auth.js';
import type { AppContext } from '../context.js';
import { conflict, notFound, parseBody, refused } from '../errors.js';

export function registerHostRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/v1/hosts', (request) => {
    requireUser(ctx.db, request, 'viewer');
    return listHosts(ctx.db).map((host) => toHostSummary(host, ctx.metrics.latest(host.id)));
  });

  app.get<{ Params: { id: string } }>('/api/v1/hosts/:id', (request) => {
    requireUser(ctx.db, request, 'viewer');
    return toHostDetail(requireHost(ctx, request.params.id));
  });

  app.post('/api/v1/hosts/pairing', async (request, reply) => {
    const user = requireUser(ctx.db, request, 'admin');
    requireCsrf(request);
    const body = parseBody(
      pairingRequestSchema,
      request.body === undefined || request.body === null ? {} : request.body,
    );
    const created = createPairingToken(ctx.db, {
      name: body.name,
      ttlSeconds: body.ttlSeconds,
      createdBy: user.id,
    });
    const origin = safeOrigin(request.protocol, request.headers.host, 'http://localhost:8080');
    const installCommand = buildInstallCommand({
      origin,
      token: created.token,
      hubKey: ctx.hubKey.publicKeySsh,
    });
    writeAudit(ctx.db, {
      userId: user.id,
      action: 'host.pairing',
      target: created.name,
      detail: { expiresAt: created.expiresAt },
      ip: request.ip,
    });
    reply.code(201);
    return { token: created.token, installCommand, expiresAt: created.expiresAt };
  });

  app.patch<{ Params: { id: string } }>('/api/v1/hosts/:id', async (request) => {
    const user = requireUser(ctx.db, request, 'admin');
    requireCsrf(request);
    const body = parseBody(updateHostRequestSchema, request.body);
    const updated = updateHostProfile(ctx.db, request.params.id, {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.labels !== undefined ? { labels: body.labels } : {}),
    });
    if (!updated) throw notFound('That machine is not one Hearth knows about.');
    writeAudit(ctx.db, {
      userId: user.id,
      hostId: updated.id,
      action: 'host.update',
      target: updated.name,
      detail: {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.labels !== undefined ? { labels: body.labels } : {}),
      },
      ip: request.ip,
    });
    return toHostDetail(updated);
  });

  app.delete<{ Params: { id: string }; Querystring: { force?: string } }>(
    '/api/v1/hosts/:id',
    async (request, reply) => {
      const user = requireUser(ctx.db, request, 'admin');
      requireCsrf(request);
      const host = requireHost(ctx, request.params.id);
      if (host.id === LOCAL_HOST_ID) {
        throw refused('LOCAL_HOST', 'The machine Hearth runs on cannot be removed.');
      }
      const stackCount = ctx.db
        .select({ id: stacksTable.id })
        .from(stacksTable)
        .where(eq(stacksTable.hostId, host.id))
        .all().length;
      if (stackCount > 0 && request.query.force !== '1') {
        throw conflict(
          'HOST_HAS_STACKS',
          'This machine still has stacks. Remove them first, or force removal.',
        );
      }
      ctx.agentHub.disconnectHost(host.id);
      // One transaction: a machine must not be left half-removed if a
      // statement fails part-way.
      ctx.db.transaction((tx) => {
        tx.delete(apps).where(eq(apps.hostId, host.id)).run();
        tx.delete(stacksTable).where(eq(stacksTable.hostId, host.id)).run();
        tx.delete(metricSamples).where(eq(metricSamples.hostId, host.id)).run();
        tx.delete(hosts).where(eq(hosts.id, host.id)).run();
      });
      writeAudit(ctx.db, {
        userId: user.id,
        hostId: host.id,
        action: 'host.remove',
        target: host.name,
        detail: { hostId: host.id, force: request.query.force === '1' },
        ip: request.ip,
      });
      reply.code(204);
      return null;
    },
  );

  app.get<{ Params: { id: string } }>('/api/v1/hosts/:id/metrics/now', async (request) => {
    requireUser(ctx.db, request, 'viewer');
    const host = requireHost(ctx, request.params.id);

    // Normally the sampler has a fresh sample; this covers the moment right
    // after boot, when the first tick has not happened yet.
    let sample = ctx.metrics.latest(host.id);
    const services = ctx.registry.get(host.id);
    if (!sample && services?.connected) {
      sample = await services.client.statsOnce();
      ctx.metrics.record(host.id, sample);
    }

    return {
      hostId: host.id,
      status: host.status,
      lastSeenAt: host.lastSeenAt,
      stale: ctx.metrics.isStale(host.id),
      sample: sample ?? null,
    };
  });

  app.get<{ Params: { id: string }; Querystring: { range?: string } }>(
    '/api/v1/hosts/:id/metrics',
    (request) => {
      requireUser(ctx.db, request, 'viewer');
      const host = requireHost(ctx, request.params.id);

      const range = metricRangeSchema.safeParse(request.query.range ?? '1h');
      if (!range.success) {
        throw refused('BAD_RANGE', 'Ask for a range of 1h, 24h, 7d or 30d.');
      }
      return ctx.metrics.series(host.id, range.data);
    },
  );
}

function requireHost(ctx: AppContext, id: string): HostRow {
  const host = getHost(ctx.db, id);
  if (!host) throw notFound('That machine is not one Hearth knows about.');
  return host;
}
