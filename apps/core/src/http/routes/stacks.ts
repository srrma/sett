import type { FastifyInstance, FastifyReply } from 'fastify';
import { eq } from 'drizzle-orm';

import {
  createStackRequestSchema,
  stackConfirmRequestSchema,
  stackDeleteRequestSchema,
  updateStackRequestSchema,
} from '@hearth/shared';

import { games, stacks as stacksTable } from '../../db/schema.js';
import { getHost } from '../../services/host-service.js';
import {
  PortInUseError,
  StackBusy,
  StackExists,
  StackInvalid,
  StackNotFound,
  StackRateLimited,
  StackReadonly,
  StackUnavailable,
  type StackAction,
  type StackService,
} from '../../services/stack-service.js';
import { requireCsrf, requireUser } from '../auth.js';
import type { AppContext } from '../context.js';
import { ApiError, parseBody } from '../errors.js';
import { requireHostServices } from '../host-services.js';

export function registerStackRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get<{ Params: { id: string } }>('/api/v1/hosts/:id/stacks', async (request) => {
    requireUser(ctx.db, request, 'viewer');
    const services = requireHostServices(ctx, request.params.id);
    if (!services.stacks) {
      throw new ApiError(
        501,
        'STACKS_UNSUPPORTED',
        'Managing stacks on that machine is not available yet.',
      );
    }
    return services.stacks.list();
  });

  app.get<{ Params: { id: string } }>('/api/v1/stacks/:id', async (request) => {
    requireUser(ctx.db, request, 'viewer');
    return mapErrors(replyless(), () => {
      const stacks = resolveStackService(ctx, request.params.id);
      return stacks.detail(request.params.id);
    });
  });

  app.post<{ Params: { id: string } }>('/api/v1/hosts/:id/stacks', async (request, reply) => {
    const user = requireUser(ctx.db, request, 'operator');
    requireCsrf(request);
    const services = requireHostServices(ctx, request.params.id);
    if (!services.stacks) {
      throw new ApiError(
        501,
        'STACKS_UNSUPPORTED',
        'Managing stacks on that machine is not available yet.',
      );
    }
    const body = parseBody(createStackRequestSchema, request.body);
    const result = await mapErrors(reply, () =>
      services.stacks!.create(body, { userId: user.id, ip: request.ip }),
    );
    reply.code(201);
    return result;
  });

  app.put<{ Params: { id: string } }>('/api/v1/stacks/:id', async (request) => {
    const user = requireUser(ctx.db, request, 'operator');
    requireCsrf(request);
    const body = parseBody(updateStackRequestSchema, request.body);
    return mapErrors(replyless(), () => {
      const stacks = resolveStackService(ctx, request.params.id);
      return stacks.update(request.params.id, body, { userId: user.id, ip: request.ip });
    });
  });

  app.post<{ Params: { id: string } }>('/api/v1/stacks/:id/adopt', async (request) => {
    const user = requireUser(ctx.db, request, 'admin');
    requireCsrf(request);
    return mapErrors(replyless(), () => {
      const stacks = resolveStackService(ctx, request.params.id);
      return stacks.adopt(request.params.id, { userId: user.id, ip: request.ip });
    });
  });

  const actions: StackAction[] = ['up', 'down', 'restart', 'pull', 'update'];
  for (const action of actions) {
    app.post<{ Params: { id: string } }>(`/api/v1/stacks/:id/${action}`, async (request, reply) => {
      const user = requireUser(ctx.db, request, 'operator');
      requireCsrf(request);
      let confirm = false;
      if (action === 'down') {
        const body = parseBody(
          stackConfirmRequestSchema,
          request.body === undefined || request.body === null ? {} : request.body,
        );
        confirm = body.confirm;
      }
      const job = await mapErrors(reply, () => {
        const stacks = resolveStackService(ctx, request.params.id);
        // Updating can recreate every container, so what they ran before is
        // kept for a day, for the "go back" button.
        if (action === 'update') ctx.ops?.updates.rememberRollback(request.params.id);
        return stacks.action(
          request.params.id,
          action,
          { userId: user.id, ip: request.ip },
          confirm,
        );
      });
      reply.code(202);
      return { jobId: job.id };
    });
  }

  app.get<{ Params: { id: string }; Querystring: { tail?: string } }>(
    '/api/v1/stacks/:id/logs',
    async (request) => {
      requireUser(ctx.db, request, 'viewer');
      const requested = Number(request.query.tail ?? 500);
      const tail = Number.isFinite(requested)
        ? Math.min(5000, Math.max(1, Math.trunc(requested)))
        : 500;
      return mapErrors(replyless(), () => {
        const stacks = resolveStackService(ctx, request.params.id);
        return stacks.logs(request.params.id, tail);
      });
    },
  );

  app.delete<{ Params: { id: string } }>('/api/v1/stacks/:id', async (request, reply) => {
    const user = requireUser(ctx.db, request, 'admin');
    requireCsrf(request);
    const body = parseBody(stackDeleteRequestSchema, request.body);
    // A game's stack is removed from the game's page, which makes the person
    // type the server's name first; the stack list must not skip that step.
    const game = ctx.db
      .select({ name: games.displayName })
      .from(games)
      .where(eq(games.stackId, request.params.id))
      .get();
    if (game) {
      throw new ApiError(
        409,
        'STACK_HAS_GAME',
        `This stack runs the server "${game.name}". Delete it from the server’s own page instead.`,
      );
    }
    await mapErrors(reply, () => {
      const stacks = resolveStackService(ctx, request.params.id);
      return stacks.remove(
        request.params.id,
        { deleteFiles: body.deleteFiles },
        { userId: user.id, ip: request.ip },
      );
    });
    reply.code(204);
    return null;
  });
}

function resolveStackService(ctx: AppContext, stackId: string): StackService {
  const row = ctx.db
    .select({ hostId: stacksTable.hostId })
    .from(stacksTable)
    .where(eq(stacksTable.id, stackId))
    .get();
  if (!row) {
    throw new StackNotFound();
  }
  const host = getHost(ctx.db, row.hostId);
  if (!host) throw new StackNotFound();
  const services = ctx.registry.get(row.hostId);
  if (!services || !services.connected) {
    throw new ApiError(503, 'AGENT_OFFLINE', 'That machine is not connected right now.');
  }
  if (!services.stacks) {
    throw new ApiError(
      501,
      'STACKS_UNSUPPORTED',
      'Managing stacks on that machine is not available yet.',
    );
  }
  return services.stacks;
}

/** Used by routes that do not need to set a header on the failure. */
function replyless(): FastifyReply {
  return { header() {} } as unknown as FastifyReply;
}

async function mapErrors<T>(reply: FastifyReply, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (error instanceof StackNotFound) {
      throw new ApiError(404, 'STACK_NOT_FOUND', error.message);
    }
    if (error instanceof StackExists) {
      throw new ApiError(409, 'STACK_EXISTS', error.message);
    }
    if (error instanceof StackBusy) {
      throw new ApiError(409, 'STACK_BUSY', error.message);
    }
    if (error instanceof StackReadonly) {
      throw new ApiError(422, 'STACK_READONLY', error.message);
    }
    if (error instanceof StackInvalid) {
      throw new ApiError(422, 'STACK_INVALID', error.message, error.detail);
    }
    if (error instanceof StackUnavailable) {
      throw new ApiError(502, 'DOCKER_UNREACHABLE', error.message, error.detail);
    }
    if (error instanceof StackRateLimited) {
      reply.header('Retry-After', String(error.retryAfterSeconds));
      throw new ApiError(429, 'RATE_LIMITED', error.message);
    }
    if (error instanceof PortInUseError) {
      throw new ApiError(422, 'PORT_IN_USE', error.message, undefined, {
        port: error.port,
        protocol: error.protocol,
        usedBy: error.usedBy,
      });
    }
    throw error;
  }
}
