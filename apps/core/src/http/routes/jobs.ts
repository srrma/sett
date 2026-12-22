import type { FastifyInstance } from 'fastify';

import { requireUser } from '../auth.js';
import type { AppContext } from '../context.js';
import { ApiError } from '../errors.js';

export function registerJobRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get<{ Params: { id: string } }>('/api/v1/jobs/:id', (request) => {
    requireUser(ctx.db, request, 'viewer');
    const job = ctx.jobs.find(request.params.id);
    if (!job) {
      throw new ApiError(
        404,
        'JOB_NOT_FOUND',
        'That job is not here. It may have finished before Hearth restarted.',
      );
    }
    return job;
  });
}
