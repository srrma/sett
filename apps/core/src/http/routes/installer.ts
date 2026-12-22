import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import type { FastifyInstance } from 'fastify';

import { ApiError } from '../errors.js';

const SCRIPT_PATH = fileURLToPath(
  new URL('../../../../installer/install-agent.sh', import.meta.url),
);

/** The one-line installer is fetched by curl before any account exists. */
export function registerInstallerRoutes(app: FastifyInstance): void {
  app.get('/install-agent.sh', (_request, reply) => {
    if (!existsSync(SCRIPT_PATH)) {
      throw new ApiError(404, 'NOT_FOUND', 'The agent installer is not included in this build.');
    }
    reply.type('text/x-shellscript; charset=utf-8');
    reply.header('Cache-Control', 'no-store');
    return reply.send(readFileSync(SCRIPT_PATH, 'utf8'));
  });
}
