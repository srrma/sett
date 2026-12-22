import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';

import { eq } from 'drizzle-orm';

import {
  sanitizeAttachInput,
  type TerminalHandlers,
  type TerminalSession,
  type TerminalMode,
} from '@hearth/agent/docker';
import {
  decodeStreamFrame,
  encodeStreamFrame,
  gameConsoleClientFrameSchema,
  streamClientFrameSchema,
  type AppLogLine,
} from '@hearth/shared';

import { apps as appsTable } from '../../db/schema.js';
import type { SessionUser } from '../../security/sessions.js';
import { LOCAL_HOST_ID } from '../../services/host-service.js';
import {
  GameConsoleUnavailable,
  GameInvalid,
  GameRateLimited,
  type GameService,
} from '../../services/game-service.js';
import { roleAtLeast, requireUser } from '../auth.js';
import type { AppContext } from '../context.js';
import { ApiError } from '../errors.js';

const MAX_BUFFERED = 1024 * 1024;

export function registerStreamRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/v1/ws/stream', { websocket: true }, (socket, request) => {
    // An unexpected throw must close this socket, not become an unhandled
    // rejection that takes the server down.
    void handleStream(socket, request, ctx).catch((error: unknown) => {
      request.log.warn({ err: error }, 'stream failed');
      close(socket, 1011, 'stream failed');
    });
  });
}

type StreamQuery = {
  kind?: string;
  hostId?: string;
  appId?: string;
  gameId?: string;
  tail?: string;
  mode?: string;
  text?: string;
};

async function handleStream(
  socket: WebSocket,
  request: FastifyRequest,
  ctx: AppContext,
): Promise<void> {
  const query = request.query as StreamQuery;
  if (!originAllowed(request)) {
    close(socket, 4403, 'This page may not open that connection.');
    return;
  }

  const { kind, appId, gameId, mode } = query;
  const terminalMode: TerminalMode = mode === 'attach' ? 'attach' : 'exec';
  const required = kind === 'terminal' ? 'admin' : 'viewer';
  let user: SessionUser;
  try {
    user = requireUser(ctx.db, request, required);
  } catch (error) {
    if (error instanceof ApiError && error.status === 403) {
      close(socket, 4403, 'Your account cannot open that connection.');
    } else {
      close(socket, 4401, 'Sign in to continue.');
    }
    return;
  }

  if (kind === 'gamelog') {
    if (!gameId) {
      close(socket, 4404, 'That stream has nothing attached to it.');
      return;
    }
    await handleGameConsole(socket, request, ctx, user, gameId, query.tail);
    return;
  }

  if (kind !== 'logs' && kind !== 'terminal') {
    close(socket, 4404, 'That kind of live connection is not available.');
    return;
  }
  if (!appId) {
    close(socket, 4404, 'That stream has nothing attached to it.');
    return;
  }

  const services = ctx.registry.forApp(appId);
  const app = services?.apps.find(appId) ?? null;
  if (!services || !app) {
    close(socket, 4404, 'That app is gone.');
    return;
  }
  if (!services.connected) {
    sendText(socket, {
      t: 'error',
      code: 'AGENT_OFFLINE',
      message: 'That machine is not connected right now.',
    });
    close(socket, 1011, 'agent offline');
    return;
  }
  if (app.state !== 'running') {
    sendText(socket, {
      t: 'error',
      code: 'APP_NOT_RUNNING',
      message: `${app.name} is not running, so it has no live connection.`,
    });
    close(socket, 1000, 'not running');
    return;
  }

  if (kind === 'terminal') {
    await handleTerminal(
      socket,
      request,
      services.client,
      appId,
      app.name,
      terminalMode,
      query.text === '1',
    );
    return;
  }
  await handleLogs(socket, services.client, appId, query.tail);
}

async function handleLogs(
  socket: WebSocket,
  client: AppContext['agent'],
  appId: string,
  rawTail: string | undefined,
): Promise<void> {
  const tail = Number(rawTail ?? 200);
  const follower = await client
    .followAppLogs(
      appId,
      { tail: Number.isInteger(tail) ? tail : 200 },
      {
        onLine(line) {
          sendLine(line);
        },
        onEnd() {
          sendText(socket, { t: 'exit', code: 0, reason: 'log-ended' });
          close(socket, 1000, 'done');
        },
        onError(error) {
          sendText(socket, {
            t: 'exit',
            code: 1011,
            reason: error instanceof Error ? error.message : 'log stream failed',
          });
          close(socket, 1011, 'upstream');
        },
      },
    )
    .catch((error: unknown) => {
      sendText(socket, {
        t: 'error',
        code: 'DOCKER_UNREACHABLE',
        message: 'That app stopped answering just now.',
      });
      close(socket, 1011, error instanceof Error ? error.message : 'upstream');
      return null;
    });

  if (!follower) return;

  // The page may have closed while Docker was opening the stream; release it
  // rather than following a log nobody reads.
  if (socket.readyState !== 1) {
    follower.stop();
    return;
  }

  sendText(socket, { t: 'ready', channel: 1, mode: 'log', echo: false });

  let dropped = false;
  function sendLine(line: AppLogLine): void {
    if (socket.readyState !== 1) return;
    if (socket.bufferedAmount > MAX_BUFFERED) {
      if (!dropped) {
        dropped = true;
        sendText(socket, { t: 'info', d: 'Skipped output to keep up.' });
      }
      return;
    }
    dropped = false;
    socket.send(encodeStreamFrame(line.stream === 'stderr' ? 2 : 1, Buffer.from(line.text)));
  }

  socket.on('message', (data: Buffer | string) => {
    if (typeof data === 'string' && data.length < 2) return;
    try {
      const frame = JSON.parse(data.toString()) as { t?: string };
      if (frame.t === 'close') {
        follower.stop();
        close(socket, 1000, 'closed by the page');
      }
    } catch {
      // A malformed frame is ignored; the stream stays useful.
    }
  });

  socket.on('close', () => follower.stop());
  // `ws` re-emits the TCP error on the socket; an EventEmitter 'error' with no
  // listener throws and would take the whole process with it.
  socket.on('error', () => follower.stop());
}

/**
 * A viewer gets the live log and nothing else; only an operator's `command`
 * frames reach the game. The check is made here, per frame, because the page
 * hiding the input box is a convenience and not a boundary.
 */
async function handleGameConsole(
  socket: WebSocket,
  request: FastifyRequest,
  ctx: AppContext,
  user: SessionUser,
  gameId: string,
  rawTail: string | undefined,
): Promise<void> {
  const services = ctx.registry.get(LOCAL_HOST_ID);
  const games: GameService | undefined = services?.games ?? undefined;
  if (!services?.connected || !games) {
    sendText(socket, {
      t: 'error',
      code: 'GAMES_UNAVAILABLE',
      message: 'Game servers are not available on this machine.',
    });
    close(socket, 1011, 'games unavailable');
    return;
  }

  let game;
  try {
    game = games.find(gameId);
  } catch {
    close(socket, 4404, 'That game is gone.');
    return;
  }
  if (game.state !== 'running') {
    sendText(socket, {
      t: 'error',
      code: 'GAME_NOT_RUNNING',
      message: `${game.name} is not running, so it has no live console.`,
    });
    close(socket, 1000, 'not running');
    return;
  }

  // The container row is the cache of Docker; the console follows its log.
  const stack = games.stackForGame(gameId);
  if (!stack) {
    close(socket, 4404, 'That game is gone.');
    return;
  }
  const child = ctx.db
    .select()
    .from(appsTable)
    .where(eq(appsTable.stackId, stack.id))
    .all()
    .find((row) => row.name === `hearth-${stack.name}`);
  if (!child) {
    close(socket, 4404, 'That game has no server container yet.');
    return;
  }

  const tail = Number(rawTail ?? 200);
  let dropped = false;
  const follower = await services.client
    .followAppLogs(
      child.id,
      { tail: Number.isInteger(tail) ? tail : 200 },
      {
        onLine(line) {
          if (socket.readyState !== 1) return;
          if (socket.bufferedAmount > MAX_BUFFERED) {
            if (!dropped) {
              dropped = true;
              sendText(socket, { t: 'info', d: 'Skipped output to keep up.' });
            }
            return;
          }
          dropped = false;
          socket.send(encodeStreamFrame(line.stream === 'stderr' ? 2 : 1, Buffer.from(line.text)));
        },
        onEnd() {
          sendText(socket, { t: 'exit', code: 0, reason: 'log-ended' });
          close(socket, 1000, 'done');
        },
        onError(error) {
          sendText(socket, {
            t: 'exit',
            code: 1011,
            reason: error instanceof Error ? error.message : 'log stream failed',
          });
          close(socket, 1011, 'upstream');
        },
      },
    )
    .catch(() => null);
  if (!follower) {
    sendText(socket, {
      t: 'error',
      code: 'DOCKER_UNREACHABLE',
      message: 'That game stopped answering just now.',
    });
    close(socket, 1011, 'upstream');
    return;
  }
  if (socket.readyState !== 1) {
    follower.stop();
    return;
  }

  sendText(socket, { t: 'ready', channel: 1, mode: game.consoleMode, echo: true });

  let stopped = false;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    follower.stop();
  };
  const canCommand = roleAtLeast(user.role, 'operator');
  const meta = { userId: user.id, ip: request.ip };

  socket.on('message', (data: Buffer | string) => {
    if (stopped) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data.toString());
    } catch {
      // A malformed frame is ignored; the stream stays useful.
      return;
    }
    const frame = gameConsoleClientFrameSchema.safeParse(parsed);
    if (!frame.success) return;
    if (frame.data.t === 'close') {
      stop();
      close(socket, 1000, 'closed by the page');
      return;
    }
    const command = frame.data.d;
    if (!canCommand) {
      request.log.warn({ userId: user.id, gameId }, 'a viewer sent a console command');
      sendText(socket, {
        t: 'error',
        code: 'FORBIDDEN',
        message: 'Your account can watch this console but cannot type into it.',
      });
      return;
    }
    void games
      .command(gameId, command, meta)
      .then((result) => {
        if (socket.readyState !== 1) return;
        if (result.output) sendText(socket, { t: 'out', d: result.output });
      })
      .catch((error: unknown) => {
        if (socket.readyState !== 1) return;
        // These carry a sentence written for the person at the console; any
        // other failure is reported as a refusal without its technical text.
        const plain =
          error instanceof GameInvalid ||
          error instanceof GameRateLimited ||
          error instanceof GameConsoleUnavailable ||
          error instanceof ApiError
            ? error.message
            : 'The server did not answer that command.';
        sendText(socket, {
          t: 'error',
          code: error instanceof GameRateLimited ? 'RATE_LIMITED' : 'COMMAND_FAILED',
          message: plain,
        });
      });
  });

  socket.on('close', stop);
  socket.on('error', stop);
}

async function handleTerminal(
  socket: WebSocket,
  request: FastifyRequest,
  client: AppContext['agent'],
  appId: string,
  appName: string,
  mode: TerminalMode,
  textMode: boolean,
): Promise<void> {
  let session: TerminalSession | null = null;
  let closed = false;
  let dropped = false;
  let ready = false;

  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    session?.close();
    session = null;
  };

  const handlers: TerminalHandlers = {
    onData(channel, data) {
      if (closed || !ready || socket.readyState !== 1) return;
      if (socket.bufferedAmount > MAX_BUFFERED) {
        if (!dropped) {
          dropped = true;
          sendText(socket, { t: 'info', d: 'Skipped output to keep up.' });
        }
        return;
      }
      dropped = false;
      socket.send(encodeStreamFrame(channel, data));
      if (textMode) {
        sendText(socket, { t: 'out', d: data.toString('utf8') });
      }
    },
    onEnd(code, reason) {
      if (closed) return;
      sendText(socket, { t: 'exit', code, reason });
      cleanup();
      close(socket, 1000, 'done');
    },
    onError() {
      if (closed) return;
      sendText(socket, {
        t: 'error',
        code: 'TERMINAL_UNAVAILABLE',
        message:
          mode === 'attach' ? 'The console stopped answering.' : 'The shell stopped answering.',
      });
      cleanup();
      close(socket, 1011, 'upstream');
    },
  };

  try {
    session = await client.openTerminalApp(appId, mode, handlers);
  } catch (error) {
    request.log.warn({ err: error, appId, mode }, 'terminal open failed');
    sendText(socket, {
      t: 'error',
      code: 'TERMINAL_UNAVAILABLE',
      message:
        mode === 'attach'
          ? 'The console could not be opened right now.'
          : 'The shell could not be opened right now.',
    });
    close(socket, 1011, 'upstream');
    return;
  }

  // The page may have closed while Docker was opening the shell.
  if (socket.readyState !== 1) {
    session.close();
    return;
  }
  const active = session;

  socket.on('close', cleanup);
  socket.on('error', cleanup);

  sendText(socket, {
    t: 'ready',
    channel: 1,
    mode: 'stdin',
    echo: true,
  });
  ready = true;
  if (!active.canResize) {
    sendText(socket, {
      t: 'info',
      d: `Attached to ${appName}. Console size is fixed for this container.`,
    });
  }

  const applyInput = (text: string, confirmed: boolean): void => {
    if (closed || !session) return;
    if (mode === 'attach') {
      const checked = sanitizeAttachInput(text, confirmed);
      if (checked.blocked) {
        sendText(socket, {
          t: 'info',
          d: 'Ctrl-C was not sent. Confirm first if you want to stop the server.',
        });
      }
      if (checked.data.length > 0) session.write(checked.data);
    } else {
      session.write(text);
    }
  };

  socket.on('message', (data: Buffer | string) => {
    if (closed) return;
    if (typeof data === 'string' && data.length < 2) return;
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(data.toString());
    } catch {
      parsedJson = null;
    }
    if (parsedJson !== null) {
      const frame = streamClientFrameSchema.safeParse(parsedJson);
      if (!frame.success) return;
      if (frame.data.t === 'resize') {
        if (active.canResize && frame.data.cols <= 1000 && frame.data.rows <= 1000) {
          void active.resize(frame.data.cols, frame.data.rows).catch(() => undefined);
        }
      } else if (frame.data.t === 'in') {
        applyInput(frame.data.d, frame.data.confirm === true);
      } else if (frame.data.t === 'command') {
        // Mobile fallback: one line typed into a box instead of keystrokes.
        applyInput(frame.data.d.endsWith('\n') ? frame.data.d : `${frame.data.d}\n`, false);
      } else if (frame.data.t === 'close') {
        cleanup();
        close(socket, 1000, 'closed by the page');
      }
      return;
    }
    // Raw binary input on a channel frame is accepted as terminal bytes too.
    if (Buffer.isBuffer(data) && data.length >= 4) {
      try {
        const frame = decodeStreamFrame(data);
        if (frame.channelId === 0 || frame.channelId === 1) {
          applyInput(Buffer.from(frame.data).toString('utf8'), false);
        }
      } catch {
        // ignore a malformed binary frame
      }
    }
  });
}

/**
 * A browser always sends Origin. Requiring it to match this host blocks a page
 * on another site from opening an authenticated socket with the session cookie.
 */
export function originAllowed(request: FastifyRequest): boolean {
  const origin = request.headers.origin;
  if (!origin) return true;
  const host = request.headers.host;
  if (!host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function sendText(socket: WebSocket, frame: Record<string, unknown>): void {
  if (socket.readyState === 1) socket.send(JSON.stringify(frame));
}

function close(socket: WebSocket, code: number, reason: string): void {
  if (socket.readyState !== 1 && socket.readyState !== 0) return;
  // A close reason is capped at 123 bytes; a long Docker error would throw.
  const text = Buffer.byteLength(reason) > 120 ? `${reason.slice(0, 117)}...` : reason;
  socket.close(code, text);
}
