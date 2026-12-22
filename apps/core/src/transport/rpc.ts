import {
  RPC_ERROR_CODES,
  agentChannelServerFrameSchema,
  decodeStreamFrame,
  encodeStreamFrame,
  rpcErrorSchema,
  rpcSuccessSchema,
  type AgentChannelServerFrame,
} from '@hearth/shared';

export const RPC_TIMEOUT_MS = 30_000;

export class RpcRemoteError extends Error {
  readonly code: number;
  readonly data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'RpcRemoteError';
    this.code = code;
    this.data = data;
  }
}

export class AgentOfflineError extends Error {
  constructor(message = 'That machine is not connected right now.') {
    super(message);
    this.name = 'AgentOfflineError';
  }
}

export type RemoteChannelHandlers = {
  onData?(data: Buffer): void;
  onFrame?(frame: AgentChannelServerFrame): void;
  onClose?(code: number, reason: string): void;
};

export type RemoteChannel = {
  readonly id: number;
  sendInput(data: Buffer): void;
  /** Input is complete: finish the file instead of discarding it. */
  end(): void;
  resize(cols: number, rows: number): void;
  close(): void;
};

export type RpcConnectionOptions = {
  sendText(text: string): void;
  sendBinary(frame: Uint8Array): void;
  timeoutMs?: number;
  onClose?: () => void;
};

export type RpcConnection = {
  request<T = unknown>(
    method: string,
    params?: unknown,
    options?: { timeoutMs?: number; longRunning?: boolean },
  ): Promise<T>;
  openChannel(
    method: string,
    params: unknown,
    handlers: RemoteChannelHandlers,
  ): Promise<RemoteChannel>;
  onNotification(method: string, handler: (params: unknown) => void): () => void;
  handleMessage(data: string | Buffer | Uint8Array): void;
  close(reason?: string): void;
  isOpen(): boolean;
};

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
};

type ActiveChannel = {
  id: number | null;
  handlers: RemoteChannelHandlers;
};

/** Frames held for channels that are not registered yet: a few, and not much. */
export const MAX_ORPHAN_CHANNELS = 32;
export const MAX_ORPHAN_BYTES = 1024 * 1024;

export function createRpcConnection(options: RpcConnectionOptions): RpcConnection {
  const timeoutMs = options.timeoutMs ?? RPC_TIMEOUT_MS;
  let open = true;
  let nextId = 1;
  const pending = new Map<number, Pending>();
  const notifications = new Map<string, Set<(params: unknown) => void>>();
  const channelsById = new Map<number, ActiveChannel>();
  const orphanFrames = new Map<number, AgentChannelServerFrame[]>();
  const orphanBytes = new Map<number, Buffer[]>();

  function rejectAll(error: Error): void {
    for (const entry of pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
    for (const channel of channelsById.values()) {
      channel.handlers.onClose?.(1011, 'connection-closed');
    }
    channelsById.clear();
    orphanFrames.clear();
    orphanBytes.clear();
    orphanedBytes = 0;
    retired.clear();
  }

  /**
   * A frame can arrive before the reply that names its channel, so a little
   * is kept for a channel not registered yet. It is bounded: by the number of
   * channels, by bytes, and never for a channel that is already over, whose
   * last frames would otherwise sit here for the life of the connection.
   */
  const retired = new Set<number>();
  let orphanedBytes = 0;

  function retire(channelId: number): void {
    channelsById.delete(channelId);
    retired.add(channelId);
    orphanFrames.delete(channelId);
    for (const chunk of orphanBytes.get(channelId) ?? []) orphanedBytes -= chunk.length;
    orphanBytes.delete(channelId);
    while (retired.size > 256) {
      retired.delete(retired.values().next().value as number);
    }
  }

  function dispatchChannelFrame(channelId: number, frame: AgentChannelServerFrame): void {
    const channel = channelsById.get(channelId);
    if (!channel) {
      if (retired.has(channelId)) return;
      const list = orphanFrames.get(channelId);
      if (!list && orphanFrames.size >= MAX_ORPHAN_CHANNELS) return;
      const next = list ?? [];
      if (next.length < 500) next.push(frame);
      orphanFrames.set(channelId, next);
      return;
    }
    channel.handlers.onFrame?.(frame);
    if (frame.t === 'error') channel.handlers.onClose?.(1011, frame.code);
    if (frame.t === 'exit') {
      retire(channelId);
      channel.handlers.onClose?.(frame.code, frame.reason);
    }
  }

  function dispatchChannelBytes(channelId: number, data: Buffer): void {
    const channel = channelsById.get(channelId);
    if (!channel) {
      if (retired.has(channelId)) return;
      if (!orphanBytes.has(channelId) && orphanBytes.size >= MAX_ORPHAN_CHANNELS) return;
      if (orphanedBytes + data.length > MAX_ORPHAN_BYTES) return;
      const list = orphanBytes.get(channelId) ?? [];
      if (list.length < 500) list.push(data);
      orphanBytes.set(channelId, list);
      orphanedBytes += data.length;
      return;
    }
    channel.handlers.onData?.(data);
  }

  function registerChannel(id: number, channel: ActiveChannel): void {
    channel.id = id;
    retired.delete(id);
    channelsById.set(id, channel);
    const frames = orphanFrames.get(id);
    orphanFrames.delete(id);
    for (const frame of frames ?? []) dispatchChannelFrame(id, frame);
    const bytes = orphanBytes.get(id);
    orphanBytes.delete(id);
    for (const data of bytes ?? []) orphanedBytes -= data.length;
    for (const data of bytes ?? []) dispatchChannelBytes(id, data);
  }

  const connection: RpcConnection = {
    request<T = unknown>(
      method: string,
      params?: unknown,
      requestOptions: { timeoutMs?: number; longRunning?: boolean } = {},
    ): Promise<T> {
      if (!open) return Promise.reject(new AgentOfflineError());
      const id = nextId;
      nextId += 1;
      return new Promise<T>((resolve, reject) => {
        const entry: Pending = {
          resolve: resolve as (value: unknown) => void,
          reject,
        };
        if (!requestOptions.longRunning) {
          const limit = requestOptions.timeoutMs ?? timeoutMs;
          entry.timer = setTimeout(() => {
            if (!pending.has(id)) return;
            pending.delete(id);
            entry.reject(
              new RpcRemoteError(
                RPC_ERROR_CODES.UPSTREAM_FAILURE,
                'The machine took too long to answer.',
              ),
            );
            try {
              options.sendText(
                JSON.stringify({
                  jsonrpc: '2.0',
                  method: '$/cancel',
                  params: { id },
                }),
              );
            } catch {
              // The socket is already gone.
            }
          }, limit);
          entry.timer.unref?.();
        }
        pending.set(id, entry);
        try {
          options.sendText(
            JSON.stringify({
              jsonrpc: '2.0',
              id,
              method,
              ...(params === undefined ? {} : { params }),
            }),
          );
        } catch (error) {
          pending.delete(id);
          if (entry.timer) clearTimeout(entry.timer);
          reject(new AgentOfflineError(error instanceof Error ? error.message : String(error)));
        }
      });
    },

    async openChannel(method, params, handlers) {
      const active: ActiveChannel = { id: null, handlers };
      // Opening a stream is a request like any other: a machine that never
      // answers must not hold the page's "Connecting…" for good. The stream
      // itself, once open, has no timeout.
      const result = await connection.request<{ channel: number }>(method, params);
      if (typeof result?.channel !== 'number') {
        throw new RpcRemoteError(
          RPC_ERROR_CODES.INVALID_REQUEST,
          'The machine did not open a stream.',
        );
      }
      if (!open) {
        throw new AgentOfflineError();
      }
      registerChannel(result.channel, active);
      const id = result.channel;
      return {
        id,
        sendInput(data) {
          if (!open || !channelsById.has(id)) return;
          options.sendBinary(encodeStreamFrame(id, data));
        },
        end() {
          if (!open || !channelsById.has(id)) return;
          options.sendText(JSON.stringify({ t: 'end', channel: id }));
        },
        resize(cols, rows) {
          if (!open || !channelsById.has(id)) return;
          options.sendText(JSON.stringify({ t: 'resize', channel: id, cols, rows }));
        },
        close() {
          if (!channelsById.has(id)) return;
          try {
            if (open) options.sendText(JSON.stringify({ t: 'close', channel: id }));
          } catch {
            // already gone
          }
          retire(id);
          handlers.onClose?.(0, 'closed');
        },
      };
    },

    onNotification(method, handler) {
      const set = notifications.get(method) ?? new Set();
      set.add(handler);
      notifications.set(method, set);
      return () => {
        set.delete(handler);
      };
    },

    handleMessage(data) {
      if (typeof data !== 'string') {
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
        try {
          const frame = decodeStreamFrame(bytes);
          dispatchChannelBytes(frame.channelId, Buffer.from(frame.data));
        } catch {
          // A malformed binary frame is ignored.
        }
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== 'object') return;
      const record = parsed as Record<string, unknown>;
      if ('t' in record && 'channel' in record && !('jsonrpc' in record)) {
        const frame = agentChannelServerFrameSchema.safeParse(parsed);
        if (frame.success) dispatchChannelFrame(frame.data.channel, frame.data);
        return;
      }
      if (record.jsonrpc === '2.0' && 'method' in record) {
        const method = String(record.method);
        for (const handler of notifications.get(method) ?? []) {
          try {
            handler(record.params);
          } catch {
            // A bad listener must not kill the socket.
          }
        }
        return;
      }
      if ('id' in record && typeof record.id === 'number') {
        const entry = pending.get(record.id);
        if (!entry) return;
        pending.delete(record.id);
        if (entry.timer) clearTimeout(entry.timer);
        const success = rpcSuccessSchema.safeParse(parsed);
        if (success.success) {
          entry.resolve(success.data.result);
          return;
        }
        const failure = rpcErrorSchema.safeParse(parsed);
        if (failure.success) {
          entry.reject(
            new RpcRemoteError(
              failure.data.error.code,
              failure.data.error.message,
              failure.data.error.data,
            ),
          );
          return;
        }
        entry.reject(
          new RpcRemoteError(RPC_ERROR_CODES.INVALID_REQUEST, 'The machine sent an invalid reply.'),
        );
      }
    },

    close(reason = 'connection closed') {
      if (!open) return;
      open = false;
      rejectAll(new AgentOfflineError(reason));
      options.onClose?.();
    },

    isOpen() {
      return open;
    },
  };
  return connection;
}
