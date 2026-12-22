import { existsSync } from 'node:fs';

import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance } from 'fastify';

import { newId } from '../ids.js';
import type { AppContext } from './context.js';
import { toFailure } from './errors.js';
import { registerAppRoutes } from './routes/apps.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerEventRoutes } from './routes/events.js';
import { registerGameRoutes } from './routes/games.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerHostRoutes } from './routes/hosts.js';
import { registerInstallerRoutes } from './routes/installer.js';
import { registerJobRoutes } from './routes/jobs.js';
import { registerOpsRoutes } from './routes/ops.js';
import { registerSetupRoutes } from './routes/setup.js';
import { registerStackRoutes } from './routes/stacks.js';
import { registerStreamRoutes } from './routes/stream.js';

export type ServerOptions = { logger?: boolean | Record<string, unknown> };

export async function buildServer(
  ctx: AppContext,
  options: ServerOptions = {},
): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 1024 * 1024,
    // Off unless the operator says a reverse proxy they control is in front:
    // a spoofable X-Forwarded-For would otherwise decide who gets rate limited.
    trustProxy: ctx.config.trustProxy,
    genReqId: () => newId(6),
  });

  await app.register(cookie);
  // One limit for every upgraded socket, the agent link included: a list of
  // containers or a file read travels the same server. 64 KiB cut the agent
  // link off on hosts with a few dozen containers; 1 MiB is the documented
  // ceiling, and the agent keeps its file replies under it.
  await app.register(websocket, { options: { maxPayload: 1024 * 1024 } });

  // The page is one bundle we wrote, so it may only load what we ship.
  // Inline styles stay allowed because Mantine and the editors set them.
  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'no-referrer');
    reply.header(
      'content-security-policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
        "img-src 'self' data:; font-src 'self' data:; connect-src 'self' ws: wss:; " +
        "object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    );
    return payload;
  });

  app.setErrorHandler((error, request, reply) => {
    const failure = toFailure(error, String(request.id));
    if (failure.status === 429) {
      // The rate limit error says how long to wait; the header is the part
      // clients and proxies understand.
      const retry = (error as { retryAfterSeconds?: unknown }).retryAfterSeconds;
      if (typeof retry === 'number')
        reply.header('Retry-After', String(Math.max(1, Math.ceil(retry))));
    }
    if (failure.status >= 500) {
      request.log.error({ err: error }, 'request failed');
    } else {
      request.log.debug({ err: error, status: failure.status }, 'request refused');
    }
    void reply.code(failure.status).send(failure.body);
  });

  ctx.agentHub.registerRoutes(app);
  registerHealthRoutes(app, ctx);
  registerSetupRoutes(app, ctx);
  registerAuthRoutes(app, ctx);
  registerInstallerRoutes(app);
  registerHostRoutes(app, ctx);
  registerAppRoutes(app, ctx);
  registerStackRoutes(app, ctx);
  registerGameRoutes(app, ctx);
  registerOpsRoutes(app, ctx);
  registerJobRoutes(app, ctx);
  registerStreamRoutes(app, ctx);
  registerEventRoutes(app, ctx);

  const webRoot = ctx.webRoot && existsSync(ctx.webRoot) ? ctx.webRoot : null;

  if (webRoot) {
    // wildcard: false keeps this from swallowing /api/*; the app's own routes
    // and the SPA fallback below do the rest.
    await app.register(fastifyStatic, { root: webRoot, wildcard: false });
    app.get<{ Params: { '*': string } }>('/assets/*', (request, reply) => {
      const asset = request.params['*'];
      if (!asset) {
        void reply.callNotFound();
        return;
      }
      return reply.sendFile(asset);
    });
  }

  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith('/api/')) {
      void reply.code(404).send({
        error: {
          code: 'NOT_FOUND',
          message: 'Hearth has nothing at that address.',
          requestId: String(request.id),
        },
      });
      return;
    }
    if (webRoot) {
      // A page route gets the app; a missing script or image is a real 404,
      // so a stale tab shows a broken asset instead of caching HTML as JS.
      const wantsHtml = (request.headers.accept ?? '').includes('text/html');
      if (request.url.startsWith('/assets/') || !wantsHtml) {
        void reply.code(404).type('text/plain').send('Not found');
        return;
      }
      void reply.type('text/html').sendFile('index.html');
      return;
    }
    // The dashboard has not been built (or this is a fresh source checkout).
    void reply
      .code(503)
      .type('text/plain')
      .send(
        'The Hearth web app has not been built yet.\n' +
          'Run "pnpm build" in the project folder, then start Hearth again.\n',
      );
  });

  return app;
}
