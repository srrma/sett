import type { FastifyInstance } from 'fastify';

import { appActionRequestSchema } from '@hearth/shared';

import { AppNotFound, type AppAction } from '../../services/app-service.js';
import { requireCsrf, requireUser } from '../auth.js';
import type { AppContext } from '../context.js';
import { requireHostServices } from '../host-services.js';
import { ApiError, notFound, parseBody } from '../errors.js';
import { AgentOfflineError, RpcRemoteError } from '../../transport/rpc.js';
import { RPC_ERROR_CODES } from '@hearth/shared';

const ACTIONS: AppAction[] = ['start', 'stop', 'restart', 'pause', 'unpause', 'remove'];

export function registerAppRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get<{
    Params: { id: string };
    Querystring: { state?: string; group?: string; stats?: string };
  }>('/api/v1/hosts/:id/apps', async (request) => {
    requireUser(ctx.db, request, 'viewer');
    const services = requireHostServices(ctx, request.params.id);
    const docker = await services.client.dockerPing();
    if (!docker.ok) {
      throw new ApiError(
        502,
        'DOCKER_UNREACHABLE',
        'Docker is not answering on this machine.',
        docker.error,
      );
    }

    const state = request.query.state === 'running' ? 'running' : 'all';
    const group =
      request.query.group === 'stack' || request.query.group === 'none'
        ? request.query.group
        : undefined;
    return services.apps.list({ state, group, withStats: request.query.stats === '1' });
  });

  app.get<{ Params: { appId: string } }>('/api/v1/apps/:appId', async (request) => {
    requireUser(ctx.db, request, 'viewer');
    const services = requireAppServices(ctx, request.params.appId);
    return translate(() => services.apps.detail(request.params.appId));
  });

  app.post<{ Params: { appId: string; action: string } }>(
    '/api/v1/apps/:appId/:action',
    async (request, reply) => {
      const user = requireUser(ctx.db, request, 'operator');
      requireCsrf(request);
      const action = request.params.action as AppAction;
      if (!ACTIONS.includes(action) || action === 'remove') {
        throw notFound('Hearth has nothing at that address.');
      }
      const body = parseBody(
        appActionRequestSchema,
        request.body === undefined || request.body === null ? {} : request.body,
      );
      const services = requireAppServices(ctx, request.params.appId);
      const result = await translate(() =>
        services.apps.act(request.params.appId, action, {
          timeoutSeconds: body.timeoutSeconds,
          userId: user.id,
          ip: request.ip,
        }),
      );
      reply.code(200);
      return { id: result.id, state: result.state, health: result.health };
    },
  );

  app.delete<{ Params: { appId: string } }>('/api/v1/apps/:appId', async (request, reply) => {
    const user = requireUser(ctx.db, request, 'admin');
    requireCsrf(request);
    const body = (request.body ?? {}) as { force?: unknown };
    const force = body.force === true;
    const services = requireAppServices(ctx, request.params.appId);
    await translate(() =>
      services.apps.act(request.params.appId, 'remove', {
        force,
        userId: user.id,
        ip: request.ip,
      }),
    );
    reply.code(204);
    return null;
  });

  app.get<{ Params: { appId: string }; Querystring: { tail?: string; follow?: string } }>(
    '/api/v1/apps/:appId/logs',
    async (request) => {
      requireUser(ctx.db, request, 'viewer');
      if (request.query.follow === '1') {
        throw new ApiError(
          400,
          'USE_STREAM',
          'Live logs use the live connection, not this address.',
        );
      }
      const requested = Number(request.query.tail ?? 200);
      const tail = Number.isFinite(requested)
        ? Math.min(5000, Math.max(1, Math.trunc(requested)))
        : 200;
      const services = requireAppServices(ctx, request.params.appId);
      return translate(() => services.apps.logs(request.params.appId, tail));
    },
  );

  app.get<{ Params: { appId: string }; Querystring: { range?: string } }>(
    '/api/v1/apps/:appId/stats',
    async (request) => {
      requireUser(ctx.db, request, 'viewer');
      const range = request.query.range ?? '1h';
      if (range !== '1h') {
        throw new ApiError(422, 'VALIDATION_FAILED', 'The app page shows the last hour.');
      }
      const services = requireAppServices(ctx, request.params.appId);
      return translate(() => services.apps.stats(request.params.appId, range));
    },
  );
}

function requireAppServices(ctx: AppContext, appId: string) {
  const services = ctx.registry.forApp(appId);
  if (!services) {
    throw new ApiError(
      404,
      'APP_NOT_FOUND',
      'Hearth does not know that app. It may have been removed.',
    );
  }
  if (!services.connected) {
    throw new ApiError(503, 'AGENT_OFFLINE', 'That machine is not connected right now.');
  }
  return services;
}

/** Docker failures become 502 with a sentence; conflicts keep their own code. */
async function translate<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof AppNotFound) {
      throw new ApiError(404, 'APP_NOT_FOUND', error.message);
    }
    if (error instanceof ApiError) throw error;
    if (error instanceof AgentOfflineError) {
      throw new ApiError(503, 'AGENT_OFFLINE', 'That machine is not connected right now.');
    }
    if (error instanceof RpcRemoteError) {
      if (error.code === RPC_ERROR_CODES.NOT_FOUND) {
        throw new ApiError(404, 'APP_NOT_FOUND', error.message);
      }
      if (error.code === RPC_ERROR_CODES.INVALID_PARAMS) {
        throw new ApiError(422, 'VALIDATION_FAILED', error.message);
      }
      throw new ApiError(502, 'DOCKER_UNREACHABLE', error.message);
    }

    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === 'string' && code.startsWith('APP_')) {
      throw new ApiError(409, code, (error as Error).message);
    }

    const status = (error as { statusCode?: unknown } | null)?.statusCode;
    if (status === 404) {
      throw new ApiError(404, 'APP_NOT_FOUND', 'That app is not on this machine any more.');
    }
    // A 304 from an action is handled as success in the service; a 409 here
    // means the daemon saw a different state than the cache did.
    if (status === 409) {
      throw new ApiError(409, 'APP_BUSY', 'That app changed a moment ago. Try again.');
    }

    if (typeof status === 'number' || isConnectionError(error) || code === 'DOCKER_TIMEOUT') {
      throw new ApiError(
        502,
        'DOCKER_UNREACHABLE',
        'Docker is not answering on this machine.',
        technicalDetail(error),
      );
    }

    // Anything else is a fault in Hearth, not a Docker problem; let the server
    // answer 500 rather than blaming the daemon.
    throw error;
  }
}

function isConnectionError(error: unknown): boolean {
  const value = (error as { code?: unknown } | null)?.code;
  return (
    value === 'ECONNREFUSED' ||
    value === 'ECONNRESET' ||
    value === 'ENOENT' ||
    value === 'EACCES' ||
    value === 'EPIPE' ||
    value === 'ETIMEDOUT'
  );
}

export function technicalDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
