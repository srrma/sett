import type { FastifyInstance } from 'fastify';
import { PassThrough } from 'node:stream';

import {
  RPC_ERROR_CODES,
  backupSettingsRequestSchema,
  createGameRequestSchema,
  deleteGameRequestSchema,
  fileOpRequestSchema,
  gameCommandRequestSchema,
  restoreBackupRequestSchema,
  updateGameConfigRequestSchema,
  updateGameLimitsRequestSchema,
  writeFileRequestSchema,
} from '@hearth/shared';

import { createWindowLimiter } from '../../security/rate-limit.js';
import { writeAudit } from '../../services/audit-service.js';
import {
  GameBusy,
  GameConsoleReadOnly,
  GameConsoleUnavailable,
  GameInvalid,
  GameNotFound,
  GameRateLimited,
  type GameService,
} from '../../services/game-service.js';
import { LOCAL_HOST_ID } from '../../services/host-service.js';
import {
  PortInUseError,
  StackBusy,
  StackExists,
  StackInvalid,
  StackRateLimited,
  StackReadonly,
  StackUnavailable,
} from '../../services/stack-service.js';
import { AgentOfflineError } from '../../transport/rpc.js';
import { requireCsrf, requireUser } from '../auth.js';
import type { AppContext } from '../context.js';
import { ApiError, parseBody } from '../errors.js';
import { requireHostServices } from '../host-services.js';

/** The docs' ceiling on file changes, per game and minute. */
const FILE_WRITES_PER_MINUTE = 20;
/**
 * A file may hold 2 MiB of text, and JSON escaping can double that; the
 * server-wide 1 MiB body limit would make such a file impossible to save.
 */
const FILE_BODY_LIMIT = 5 * 1024 * 1024;

/**
 * A refusal from the agent, which travels as a JSON-RPC code: shown as a
 * sentence a person can act on, never as an internal error with a host path.
 */
function agentFailure(error: unknown): ApiError | null {
  if (error instanceof AgentOfflineError) {
    return new ApiError(503, 'AGENT_OFFLINE', error.message);
  }
  if (!error || typeof error !== 'object' || !('code' in error)) return null;
  if (typeof error.code !== 'number') return null;
  const message = error instanceof Error ? error.message : String(error);
  switch (error.code) {
    case RPC_ERROR_CODES.FORBIDDEN:
      return new ApiError(400, 'FORBIDDEN_PATH', 'That path is outside the game’s data folder.');
    case RPC_ERROR_CODES.NOT_FOUND:
      return new ApiError(404, 'NOT_FOUND', message);
    case RPC_ERROR_CODES.CONFLICT:
      return new ApiError(409, 'CONFLICT', message);
    case RPC_ERROR_CODES.INSUFFICIENT_DISK:
      return new ApiError(422, 'INSUFFICIENT_DISK', message);
    case RPC_ERROR_CODES.INVALID_PARAMS:
      return new ApiError(400, 'VALIDATION_FAILED', message);
    default:
      return new ApiError(422, 'FILE_OPERATION_FAILED', message);
  }
}

export function toApiError(error: unknown): ApiError {
  if (error instanceof GameNotFound) return new ApiError(404, 'GAME_NOT_FOUND', error.message);
  if (error instanceof GameInvalid) {
    return new ApiError(422, 'GAME_INVALID', error.message, error.detail);
  }
  if (error instanceof GameBusy) return new ApiError(409, 'GAME_BUSY', error.message);
  if (error instanceof StackBusy) return new ApiError(409, 'GAME_BUSY', error.message);
  if (error instanceof GameConsoleReadOnly) {
    return new ApiError(409, 'CONSOLE_READ_ONLY', error.message);
  }
  if (error instanceof GameConsoleUnavailable) {
    return new ApiError(409, 'CONSOLE_UNAVAILABLE', error.message);
  }
  if (error instanceof GameRateLimited || error instanceof StackRateLimited) {
    // The wait time travels on the error; the server's handler turns it into
    // the Retry-After header.
    return Object.assign(new ApiError(429, 'RATE_LIMITED', error.message), {
      retryAfterSeconds: error.retryAfterSeconds,
    });
  }
  if (error instanceof PortInUseError) {
    return new ApiError(422, 'PORT_IN_USE', error.message, undefined, {
      port: error.port,
      protocol: error.protocol,
      usedBy: error.usedBy,
    });
  }
  if (error instanceof StackExists) return new ApiError(409, 'GAME_INVALID', error.message);
  if (error instanceof StackInvalid) {
    return new ApiError(422, 'GAME_INVALID', error.message, error.detail);
  }
  if (error instanceof StackReadonly) return new ApiError(422, 'GAME_INVALID', error.message);
  if (error instanceof StackUnavailable) {
    return new ApiError(502, 'DOCKER_UNREACHABLE', error.message, error.detail);
  }
  if (error && typeof error === 'object' && 'code' in error && error.code === 'FORBIDDEN_PATH') {
    return new ApiError(400, 'FORBIDDEN_PATH', 'That path is outside the game’s data folder.');
  }
  const fromAgent = agentFailure(error);
  if (fromAgent) return fromAgent;
  return error instanceof ApiError
    ? error
    : new ApiError(
        500,
        'INTERNAL_ERROR',
        'Something went wrong on the machine. Try again; if it keeps happening, check the log.',
        error instanceof Error ? error.message : String(error),
      );
}

export function registerGameRoutes(app: FastifyInstance, ctx: AppContext): void {
  async function wrap<T>(
    run: () => Promise<T> | T,
    refused?: { userId: string; ip: string; gameId: string },
  ): Promise<T> {
    try {
      return await run();
    } catch (error) {
      const api = toApiError(error);
      // A path that tries to leave the data folder is worth a record, whoever
      // tried it and whether or not it could have worked.
      if (api.code === 'FORBIDDEN_PATH' && refused) {
        writeAudit(ctx.db, {
          userId: refused.userId,
          hostId: LOCAL_HOST_ID,
          action: 'file.refused',
          target: refused.gameId,
          ip: refused.ip,
        });
      }
      throw api;
    }
  }

  const localGames = (): GameService => {
    const services = requireHostServices(ctx, LOCAL_HOST_ID);
    if (!services.games) {
      throw new ApiError(
        503,
        'GAMES_UNAVAILABLE',
        'Game servers are not available on this machine.',
      );
    }
    return services.games;
  };

  const refusedBy = (
    user: { id: string },
    request: { ip: string },
    gameId: string,
  ): { userId: string; ip: string; gameId: string } => ({
    userId: user.id,
    ip: request.ip,
    gameId,
  });

  const fileWrites = createWindowLimiter({ limit: FILE_WRITES_PER_MINUTE });
  const allowFileWrite = (gameId: string): void => {
    const decision = fileWrites.hit(gameId);
    if (!decision.allowed) throw new GameRateLimited(decision.retryAfterSeconds);
  };

  app.get('/api/v1/games/templates', (request) => {
    requireUser(ctx.db, request, 'viewer');
    return localGames().templates();
  });

  app.get<{ Params: { id: string } }>('/api/v1/hosts/:id/games', async (request) => {
    requireUser(ctx.db, request, 'viewer');
    const services = requireHostServices(ctx, request.params.id);
    if (!services.games) {
      throw new ApiError(
        501,
        'GAMES_UNSUPPORTED',
        'Game servers on that machine are not available yet.',
      );
    }
    return wrap(() => services.games!.list());
  });

  app.post<{ Params: { id: string } }>('/api/v1/hosts/:id/games', async (request, reply) => {
    const user = requireUser(ctx.db, request, 'operator');
    requireCsrf(request);
    const services = requireHostServices(ctx, request.params.id);
    if (!services.games) {
      throw new ApiError(
        501,
        'GAMES_UNSUPPORTED',
        'Game servers on that machine are not available yet.',
      );
    }
    const body = parseBody(createGameRequestSchema, request.body);
    const result = await wrap(() =>
      services.games!.create(body, { userId: user.id, ip: request.ip }),
    );
    return reply.code(201).send(result);
  });

  app.get<{ Params: { id: string } }>('/api/v1/games/:id', async (request) => {
    requireUser(ctx.db, request, 'viewer');
    return wrap(() => localGames().detail(request.params.id));
  });

  for (const action of ['start', 'stop', 'restart'] as const) {
    app.post<{ Params: { id: string } }>(`/api/v1/games/:id/${action}`, async (request) => {
      const user = requireUser(ctx.db, request, 'operator');
      requireCsrf(request);
      return wrap(() =>
        localGames().action(request.params.id, action, { userId: user.id, ip: request.ip }),
      );
    });
  }

  app.post<{ Params: { id: string } }>('/api/v1/games/:id/limits', async (request) => {
    const user = requireUser(ctx.db, request, 'operator');
    requireCsrf(request);
    const body = parseBody(updateGameLimitsRequestSchema, request.body);
    return wrap(() =>
      localGames().setLimits(request.params.id, body.limits, body.confirmRunning === true, {
        userId: user.id,
        ip: request.ip,
      }),
    );
  });

  app.post<{ Params: { id: string } }>('/api/v1/games/:id/command', async (request) => {
    const user = requireUser(ctx.db, request, 'operator');
    requireCsrf(request);
    const body = parseBody(gameCommandRequestSchema, request.body);
    return wrap(() =>
      localGames().command(request.params.id, body.command, { userId: user.id, ip: request.ip }),
    );
  });

  // ---- backups ----

  app.get<{ Params: { id: string } }>('/api/v1/games/:id/backups', async (request) => {
    requireUser(ctx.db, request, 'viewer');
    const detail = await wrap(() => localGames().detail(request.params.id));
    return detail.backups;
  });

  app.post<{ Params: { id: string } }>('/api/v1/games/:id/backups', async (request) => {
    const user = requireUser(ctx.db, request, 'operator');
    requireCsrf(request);
    return wrap(async () => ({
      backup: await localGames().createBackup(request.params.id, 'manual', {
        userId: user.id,
        ip: request.ip,
      }),
    }));
  });

  app.post<{ Params: { id: string; backupId: string } }>(
    '/api/v1/games/:id/backups/:backupId/restore',
    async (request) => {
      const user = requireUser(ctx.db, request, 'admin');
      requireCsrf(request);
      parseBody(restoreBackupRequestSchema, request.body);
      return wrap(() =>
        localGames().restoreBackup(request.params.id, request.params.backupId, {
          userId: user.id,
          ip: request.ip,
        }),
      );
    },
  );

  app.delete<{ Params: { id: string; backupId: string } }>(
    '/api/v1/games/:id/backups/:backupId',
    async (request) => {
      const user = requireUser(ctx.db, request, 'admin');
      requireCsrf(request);
      await wrap(() =>
        localGames().deleteBackup(request.params.id, request.params.backupId, {
          userId: user.id,
          ip: request.ip,
        }),
      );
      return { ok: true };
    },
  );

  app.patch<{ Params: { id: string } }>('/api/v1/games/:id/backup-settings', async (request) => {
    const user = requireUser(ctx.db, request, 'operator');
    requireCsrf(request);
    const body = parseBody(backupSettingsRequestSchema, request.body);
    return wrap(() =>
      localGames().setBackupSettings(request.params.id, body, {
        userId: user.id,
        ip: request.ip,
      }),
    );
  });

  app.get<{ Params: { id: string } }>('/api/v1/games/:id/players', async (request) => {
    requireUser(ctx.db, request, 'viewer');
    return wrap(() => localGames().players(request.params.id));
  });

  app.delete<{ Params: { id: string } }>('/api/v1/games/:id', async (request) => {
    const user = requireUser(ctx.db, request, 'admin');
    requireCsrf(request);
    const body = parseBody(deleteGameRequestSchema, request.body);
    await wrap(() =>
      localGames().remove(request.params.id, body, { userId: user.id, ip: request.ip }),
    );
    return { ok: true };
  });

  // ---- files: every path is relative to the game's data folder ----

  const fileScope = (gameId: string) => {
    const stack = localGames().stackForGame(gameId);
    if (!stack) throw new GameNotFound();
    return { kind: 'game' as const, gameId, stackName: stack.name };
  };

  app.get<{ Params: { id: string }; Querystring: { path?: string } }>(
    '/api/v1/games/:id/files',
    async (request) => {
      const user = requireUser(ctx.db, request, 'viewer');
      return wrap(
        async () => {
          const scope = fileScope(request.params.id);
          return ctx.agent.fsList(scope, request.query.path ?? '');
        },
        refusedBy(user, request, request.params.id),
      );
    },
  );

  app.get<{ Params: { id: string }; Querystring: { path?: string } }>(
    '/api/v1/games/:id/files/content',
    async (request) => {
      const user = requireUser(ctx.db, request, 'viewer');
      return wrap(
        async () => {
          const scope = fileScope(request.params.id);
          return ctx.agent.fsRead(scope, request.query.path ?? '');
        },
        refusedBy(user, request, request.params.id),
      );
    },
  );

  app.get<{ Params: { id: string }; Querystring: { path?: string } }>(
    '/api/v1/games/:id/files/download',
    async (request, reply) => {
      requireUser(ctx.db, request, 'viewer');
      const path = request.query.path;
      if (!path) throw new GameInvalid('Say which file to download.');
      const scope = fileScope(request.params.id);
      const stream = new PassThrough();
      let download: { stop(): void } | null = null;
      try {
        // shortcut: a slow browser lets the stream buffer in memory, add a pause
        // frame to the channel if downloads grow past a few hundred MB
        download = await ctx.agent.fsDownload(scope, path, {
          onData(data) {
            stream.write(data);
          },
          onEnd() {
            stream.end();
          },
          onError(error) {
            stream.destroy(error instanceof Error ? error : new Error(String(error)));
          },
        });
      } catch (error) {
        throw toApiError(error);
      }
      const name = (path.split('/').pop() || 'file').replace(/[^A-Za-z0-9._-]/g, '_');
      reply.header('content-type', 'application/octet-stream');
      reply.header('content-disposition', `attachment; filename="${name}"`);
      request.raw.on('close', () => download?.stop());
      return reply.send(stream);
    },
  );

  // A raw upload body stays a stream: buffering a 1 GiB file would be a memory hole.
  app.addContentTypeParser('application/octet-stream', (_request, payload, done) => {
    done(null, payload);
  });

  app.post<{ Params: { id: string }; Querystring: { path?: string } }>(
    '/api/v1/games/:id/files/upload',
    { bodyLimit: 1024 * 1024 * 1024 + 1024 },
    async (request) => {
      requireUser(ctx.db, request, 'operator');
      requireCsrf(request);
      const path = request.query.path;
      if (!path) throw new GameInvalid('Say which file to upload.');
      allowFileWrite(request.params.id);
      const scope = fileScope(request.params.id);
      const body = request.body as AsyncIterable<Uint8Array> | undefined;
      if (!body || typeof body[Symbol.asyncIterator] !== 'function') {
        throw new GameInvalid('The upload was empty.');
      }
      const length = Number(request.headers['content-length']);
      try {
        await ctx.agent.fsUpload(
          scope,
          path,
          body,
          Number.isFinite(length) && length > 0 ? length : undefined,
        );
      } catch (error) {
        throw toApiError(error);
      }
      return { ok: true };
    },
  );

  app.put<{ Params: { id: string } }>(
    '/api/v1/games/:id/files/content',
    { bodyLimit: FILE_BODY_LIMIT },
    async (request) => {
      const user = requireUser(ctx.db, request, 'operator');
      requireCsrf(request);
      const body = parseBody(writeFileRequestSchema, request.body);
      return wrap(
        async () => {
          allowFileWrite(request.params.id);
          const scope = fileScope(request.params.id);
          return ctx.agent.fsWrite(scope, body.path, body.content, body.createBackup !== false);
        },
        refusedBy(user, request, request.params.id),
      );
    },
  );

  app.post<{ Params: { id: string } }>('/api/v1/games/:id/files', async (request) => {
    const user = requireUser(ctx.db, request, 'operator');
    requireCsrf(request);
    const body = parseBody(fileOpRequestSchema, request.body);
    return wrap(
      async () => {
        allowFileWrite(request.params.id);
        const scope = fileScope(request.params.id);
        if (body.op === 'mkdir') return ctx.agent.fsMkdir(scope, body.path);
        if (body.op === 'rename') return ctx.agent.fsRename(scope, body.path, body.to);
        if (body.op === 'delete') return ctx.agent.fsDelete(scope, body.path);
        if (body.op === 'zip') return ctx.agent.fsZip(scope, body.path, body.to);
        return ctx.agent.fsUnzip(scope, body.path, body.to);
      },
      refusedBy(user, request, request.params.id),
    );
  });

  // ---- settings: the template's config files, parsed, not raw text ----

  app.get<{ Params: { id: string }; Querystring: { path?: string } }>(
    '/api/v1/games/:id/config',
    async (request) => {
      requireUser(ctx.db, request, 'viewer');
      return wrap(async () => {
        const game = localGames();
        const detail = await game.detail(request.params.id);
        const file =
          detail.configFiles.find((entry) => entry.path === request.query.path) ??
          detail.configFiles[0];
        if (!file) throw new GameInvalid('This game has no settings file to edit.');
        const scope = fileScope(request.params.id);
        const read = await ctx.agent.gameConfigRead(scope, file.path, file.format);
        return {
          path: file.path,
          format: file.format,
          restartRequired: file.restartRequired,
          document: read.document,
          raw: read.raw,
          truncated: read.truncated === true,
        };
      });
    },
  );

  app.put<{ Params: { id: string } }>('/api/v1/games/:id/config', async (request) => {
    requireUser(ctx.db, request, 'operator');
    requireCsrf(request);
    const body = parseBody(updateGameConfigRequestSchema, request.body);
    return wrap(async () => {
      const game = localGames();
      const detail = await game.detail(request.params.id);
      // Only a file the template declares is edited as settings. An unknown
      // path used to fall through to the first declared file's format and be
      // written anyway, which put parsed settings into any file it named.
      const file = detail.configFiles.find((entry) => entry.path === body.path);
      if (!file) {
        throw new GameInvalid(
          'Hearth changes settings only in the files this game declares. Use the Files tab to edit other files.',
        );
      }
      allowFileWrite(request.params.id);
      const scope = fileScope(request.params.id);
      return ctx.agent.gameConfigWrite(scope, file.path, file.format, body.values);
    });
  });
}
