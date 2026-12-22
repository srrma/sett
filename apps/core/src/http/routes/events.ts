import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';

import { wsClientFrameSchema, type WsEvent } from '@hearth/shared';

import { requireUser } from '../auth.js';
import type { AppContext } from '../context.js';

const MAX_BUFFERED = 1024 * 1024;

export function registerEventRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/v1/ws/events', { websocket: true }, (socket, request) => {
    const origin = request.headers.origin;
    const host = request.headers.host;
    if (origin && host) {
      try {
        if (new URL(origin).host !== host) {
          close(socket, 4403, 'This page may not open that connection.');
          return;
        }
      } catch {
        close(socket, 4403, 'This page may not open that connection.');
        return;
      }
    }

    try {
      requireUser(ctx.db, request, 'viewer');
    } catch {
      close(socket, 4401, 'Sign in to see live updates.');
      return;
    }

    const send = (event: WsEvent): void => {
      if (socket.readyState !== 1) return;
      if (socket.bufferedAmount > MAX_BUFFERED) return;
      socket.send(JSON.stringify(event));
    };

    let unsubscribe: (() => void) | null = null;
    const clear = (): void => {
      unsubscribe?.();
      unsubscribe = null;
    };

    try {
      send(ctx.events.hello());
    } catch {
      close(socket, 1011, 'events failed');
      return;
    }
    unsubscribe = ctx.events.subscribe(null, send);

    socket.on('message', (data: Buffer | string | Buffer[]) => {
      const text = typeof data === 'string' ? data : Buffer.isBuffer(data) ? data.toString() : null;
      if (text === null) return;
      try {
        const parsed = wsClientFrameSchema.safeParse(JSON.parse(text) as unknown);
        if (!parsed.success) return;
        clear();
        unsubscribe = ctx.events.subscribe(parsed.data.topics, send);
      } catch {
        // Ignore malformed frames; the connection stays useful.
      }
    });

    socket.on('close', clear);
    socket.on('error', clear);
  });
}

function close(socket: WebSocket, code: number, reason: string): void {
  if (socket.readyState !== 1 && socket.readyState !== 0) return;
  socket.close(code, Buffer.byteLength(reason) > 120 ? `${reason.slice(0, 117)}...` : reason);
}
