import {
  RPC_ERROR_CODES as SHARED_RPC_ERROR_CODES,
  agentChannelClientFrameSchema,
  decodeStreamFrame,
  encodeStreamFrame,
  rpcRequestSchema,
  type AgentChannelClientFrame,
  type AgentChannelServerFrame,
  type RpcError,
  type RpcSuccess,
} from '@hearth/shared';

export const RPC_ERROR_CODES = SHARED_RPC_ERROR_CODES;
export const DEFAULT_RPC_TIMEOUT_MS = 30_000;
export const DEFAULT_RPC_CONCURRENCY = 8;
export const DEFAULT_MAX_BUFFERED = 1024 * 1024;

export class RpcFailure extends Error {
  readonly code: number;
  readonly data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'RpcFailure';
    this.code = code;
    this.data = data;
  }
}

export type ChannelHandlers = {
  onInput?(data: Buffer): void;
  onResize?(cols: number, rows: number): void;
  /** The hub sent everything it has: finish the file instead of dropping it. */
  onEnd?(): void;
  onClose?(): void;
};

export type Channel = {
  readonly id: number;
  isOpen(): boolean;
  sendData(data: Uint8Array): void;
  sendReady(mode: 'stdin' | 'log', echo: boolean): void;
  sendLine(stream: 'stdout' | 'stderr', text: string): void;
  sendInfo(text: string): void;
  sendError(code: string, message: string): void;
  sendExit(code: number, reason: string): void;
  close(code?: number, reason?: string): void;
};

export type ChannelMux = {
  open(handlers?: ChannelHandlers): Channel;
  has(id: number): boolean;
  activeCount(): number;
  handleBinary(frame: Uint8Array): void;
  handleControl(raw: unknown): boolean;
  closeAll(): void;
};

export type ChannelMuxOptions = {
  sendBinary(frame: Uint8Array): void;
  sendText(frame: AgentChannelServerFrame): void;
  bufferedAmount?: () => number;
  maxBuffered?: number;
  /** Drop counter hook for tests and metrics. */
  onDrop?: () => void;
};

/**
 * Assigns one channel id per open stream and routes binary frames by that id.
 * A uint32 wraps; active ids are skipped, so ids never collide while in use.
 */
export function createChannelMux(options: ChannelMuxOptions): ChannelMux {
  const maxBuffered = options.maxBuffered ?? DEFAULT_MAX_BUFFERED;
  const buffered = options.bufferedAmount ?? (() => 0);
  const channels = new Map<number, { handlers: ChannelHandlers; dropped: boolean }>();
  let nextId = 1;

  function allocate(): number {
    for (let tries = 0; tries <= channels.size; tries += 1) {
      const id = nextId;
      nextId = nextId >= 0xffffffff ? 1 : nextId + 1;
      if (!channels.has(id)) return id;
    }
    throw new RpcFailure(RPC_ERROR_CODES.CONFLICT, 'No channel id is free.');
  }

  function makeChannel(id: number): Channel {
    const entry = channels.get(id);
    if (!entry) throw new Error('channel closed');
    const { handlers } = entry;
    const sendText = (frame: AgentChannelServerFrame) => {
      if (channels.has(id)) options.sendText(frame);
    };
    return {
      id,
      isOpen() {
        return channels.has(id);
      },
      sendData(data) {
        if (!channels.has(id)) return;
        // Backpressure drops whole frames, never fractions of one; the reader
        // sees one notice instead of a torn escape sequence or log line.
        if (buffered() > maxBuffered) {
          if (!entry.dropped) {
            entry.dropped = true;
            options.onDrop?.();
            sendText({ t: 'info', channel: id, d: 'Skipped output to keep up.' });
          }
          return;
        }
        entry.dropped = false;
        options.sendBinary(encodeStreamFrame(id, data));
      },
      sendReady(mode, echo) {
        sendText({ t: 'ready', channel: id, mode, echo });
      },
      sendLine(stream, text) {
        if (!channels.has(id)) return;
        if (buffered() > maxBuffered) {
          if (!entry.dropped) {
            entry.dropped = true;
            options.onDrop?.();
            sendText({ t: 'info', channel: id, d: 'Skipped output to keep up.' });
          }
          return;
        }
        entry.dropped = false;
        sendText({ t: 'line', channel: id, stream, text });
      },
      sendInfo(text) {
        sendText({ t: 'info', channel: id, d: text });
      },
      sendError(code, message) {
        sendText({ t: 'error', channel: id, code, message });
      },
      sendExit(code, reason) {
        sendText({ t: 'exit', channel: id, code, reason });
      },
      close(code = 0, reason = 'closed') {
        if (!channels.has(id)) return;
        sendText({ t: 'exit', channel: id, code, reason });
        channels.delete(id);
        handlers.onClose?.();
      },
    };
  }

  return {
    open(handlers = {}) {
      const id = allocate();
      channels.set(id, { handlers, dropped: false });
      return makeChannel(id);
    },
    has(id) {
      return channels.has(id);
    },
    activeCount() {
      return channels.size;
    },
    handleBinary(frame) {
      let decoded: { channelId: number; data: Uint8Array };
      try {
        decoded = decodeStreamFrame(frame);
      } catch {
        return;
      }
      const entry = channels.get(decoded.channelId);
      if (!entry) return;
      entry.handlers.onInput?.(Buffer.from(decoded.data));
    },
    handleControl(raw) {
      const parsed = agentChannelClientFrameSchema.safeParse(raw);
      if (!parsed.success) return false;
      const frame: AgentChannelClientFrame = parsed.data;
      const entry = channels.get(frame.channel);
      if (!entry) return false;
      if (frame.t === 'resize') {
        if (frame.cols <= 1000 && frame.rows <= 1000)
          entry.handlers.onResize?.(frame.cols, frame.rows);
      } else if (frame.t === 'in') {
        entry.handlers.onInput?.(Buffer.from(frame.d, 'utf8'));
      } else if (frame.t === 'end') {
        entry.handlers.onEnd?.();
      } else if (frame.t === 'close') {
        const channel = makeChannel(frame.channel);
        channel.close(0, 'closed by the hub');
      }
      return true;
    },
    closeAll() {
      for (const id of [...channels.keys()]) {
        const channel = makeChannel(id);
        channel.close(0, 'connection closed');
      }
    },
  };
}

export type RpcContext = {
  requestId: string | number;
  signal: AbortSignal;
  channels: ChannelMux;
  notify(method: string, params?: unknown): void;
};

export type RpcHandler = (params: unknown, context: RpcContext) => Promise<unknown> | unknown;

export type RpcDispatcherOptions = {
  handlers: Record<string, RpcHandler>;
  sendText: (text: string) => void;
  sendBinary?: (frame: Uint8Array) => void;
  bufferedAmount?: () => number;
  maxBuffered?: number;
  timeoutMs?: number;
  concurrency?: number;
  /** Methods that keep a channel or stream open past the request timeout. */
  longRunning?: string[];
  onDrop?: () => void;
  onNotification?: (method: string, params: unknown) => void;
};

export type RpcDispatcher = {
  channels: ChannelMux;
  handleMessage(data: string | Buffer | Uint8Array): void;
  close(): void;
  inFlight(): number;
};

type Pending = {
  id: string | number;
  method: string;
  params: unknown;
  controller: AbortController;
  settled: boolean;
  timer?: NodeJS.Timeout;
  run?: () => void;
};

/**
 * JSON-RPC 2.0 methods, channel control frames and binary channel data share
 * one agent socket. At most `concurrency` handlers run at once; the rest wait.
 * A normal request that does not finish in `timeoutMs` gets -32000.
 */
export function createRpcDispatcher(options: RpcDispatcherOptions): RpcDispatcher {
  const timeoutMs = options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  const concurrency = options.concurrency ?? DEFAULT_RPC_CONCURRENCY;
  const longRunning = new Set(options.longRunning ?? []);
  const sendBinary = options.sendBinary ?? (() => undefined);
  const channels = createChannelMux({
    sendBinary,
    sendText: (frame) => options.sendText(JSON.stringify(frame)),
    bufferedAmount: options.bufferedAmount,
    maxBuffered: options.maxBuffered,
    onDrop: options.onDrop,
  });

  const running = new Set<Pending>();
  const queue: Pending[] = [];
  const all = new Map<Pending, true>();

  function replySuccess(id: string | number, result: unknown): void {
    const message: RpcSuccess = { jsonrpc: '2.0', id, result };
    options.sendText(JSON.stringify(message));
  }

  function replyError(id: string | number | null, code: number, message: string, data?: unknown) {
    const error: RpcError = {
      jsonrpc: '2.0',
      id,
      error: data === undefined ? { code, message } : { code, message, data },
    };
    options.sendText(JSON.stringify(error));
  }

  function finish(pending: Pending, run?: () => void): void {
    if (pending.settled) return;
    pending.settled = true;
    if (pending.timer) clearTimeout(pending.timer);
    running.delete(pending);
    all.delete(pending);
    pending.run = undefined;
    const queued = queue.indexOf(pending);
    if (queued >= 0) queue.splice(queued, 1);
    if (run) run();
  }

  function start(pending: Pending): void {
    if (pending.settled) return;
    running.add(pending);
    const handler = options.handlers[pending.method];
    if (!handler) {
      finish(pending, () =>
        replyError(pending.id, RPC_ERROR_CODES.METHOD_NOT_FOUND, 'Unknown method.'),
      );
      return;
    }
    if (!longRunning.has(pending.method)) {
      pending.timer = setTimeout(() => {
        if (pending.settled) return;
        pending.controller.abort(
          new RpcFailure(RPC_ERROR_CODES.UPSTREAM_FAILURE, 'Request timed out.'),
        );
        finish(pending, () =>
          replyError(
            pending.id,
            RPC_ERROR_CODES.UPSTREAM_FAILURE,
            'The agent took too long to answer.',
          ),
        );
        // A slot is free again; what was waiting for it must not sit there.
        drain();
      }, timeoutMs);
      pending.timer.unref?.();
    }
    const context: RpcContext = {
      requestId: pending.id,
      signal: pending.controller.signal,
      channels,
      notify(method, params) {
        options.sendText(JSON.stringify({ jsonrpc: '2.0', method, params: params ?? {} }));
      },
    };
    Promise.resolve()
      .then(() => handler(pending.params, context))
      .then(
        (result) => {
          finish(pending, () => replySuccess(pending.id, result ?? null));
          drain();
        },
        (error: unknown) => {
          // A refused path is the one failure the hub shows as its own error
          // code (and as HTTP 400), not as an upstream problem.
          const refusedPath =
            error instanceof Error && (error as { code?: unknown }).code === 'FORBIDDEN_PATH';
          const failure =
            error instanceof RpcFailure
              ? error
              : new RpcFailure(
                  refusedPath ? RPC_ERROR_CODES.FORBIDDEN : RPC_ERROR_CODES.UPSTREAM_FAILURE,
                  error instanceof Error ? error.message : 'The agent could not finish that.',
                );
          finish(pending, () =>
            replyError(pending.id, failure.code, failure.message, failure.data),
          );
          drain();
        },
      );
  }

  function drain(): void {
    while (running.size < concurrency && queue.length > 0) {
      const next = queue.shift();
      if (!next || next.settled) continue;
      start(next);
    }
  }

  function cancel(id: string | number): void {
    for (const pending of [...all.keys()]) {
      if (pending.id !== id) continue;
      pending.controller.abort();
      const queued = queue.indexOf(pending);
      if (queued >= 0) queue.splice(queued, 1);
      pending.settled = true;
      if (pending.timer) clearTimeout(pending.timer);
      running.delete(pending);
      all.delete(pending);
    }
    drain();
  }

  const dispatcher: RpcDispatcher = {
    channels,
    handleMessage(data) {
      if (typeof data !== 'string') {
        channels.handleBinary(data instanceof Uint8Array ? data : new Uint8Array(data));
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        replyError(null, RPC_ERROR_CODES.PARSE_ERROR, 'The message was not valid JSON.');
        return;
      }
      if (parsed && typeof parsed === 'object' && 't' in parsed && !('jsonrpc' in parsed)) {
        channels.handleControl(parsed);
        return;
      }
      if (
        parsed &&
        typeof parsed === 'object' &&
        (parsed as { method?: unknown }).method === '$/cancel'
      ) {
        const params = (parsed as { params?: { id?: unknown } }).params;
        if (typeof params?.id === 'string' || typeof params?.id === 'number') cancel(params.id);
        return;
      }
      if (
        parsed &&
        typeof parsed === 'object' &&
        'jsonrpc' in parsed &&
        'method' in parsed &&
        !('id' in parsed)
      ) {
        const notification = parsed as { method: string; params?: unknown };
        options.onNotification?.(notification.method, notification.params);
        return;
      }
      const request = rpcRequestSchema.safeParse(parsed);
      if (!request.success) {
        const id =
          parsed && typeof parsed === 'object' && 'id' in parsed
            ? ((parsed as { id?: unknown }).id ?? null)
            : null;
        replyError(
          typeof id === 'string' || typeof id === 'number' ? id : null,
          RPC_ERROR_CODES.INVALID_REQUEST,
          'That was not a JSON-RPC request.',
        );
        return;
      }
      const pending: Pending = {
        id: request.data.id,
        method: request.data.method,
        params: request.data.params,
        controller: new AbortController(),
        settled: false,
      };
      all.set(pending, true);
      if (running.size >= concurrency) queue.push(pending);
      else start(pending);
    },
    close() {
      for (const pending of [...all.keys()]) {
        pending.controller.abort();
        if (pending.timer) clearTimeout(pending.timer);
        pending.settled = true;
      }
      all.clear();
      queue.length = 0;
      running.clear();
      channels.closeAll();
    },
    inFlight() {
      return running.size;
    },
  };
  return dispatcher;
}

/** 1 s → 60 s, with jitter so many machines do not reconnect in lockstep. */
export function reconnectDelay(attempt: number, random = Math.random): number {
  const base = Math.min(60_000, 1_000 * 2 ** Math.min(attempt, 6));
  return Math.round(base * (0.5 + random() * 0.5));
}
