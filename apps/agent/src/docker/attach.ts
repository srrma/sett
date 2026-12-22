export type TerminalMode = 'exec' | 'attach';

export type TerminalHandlers = {
  onData(channel: 1 | 2, data: Buffer): void;
  onEnd(code: number, reason: string): void;
  onError(error: unknown): void;
};

export type TerminalSession = {
  mode: TerminalMode;
  tty: boolean;
  /** Attach mode cannot resize: the container's PTY size was fixed at create time. */
  canResize: boolean;
  write(data: string): void;
  resize(cols: number, rows: number): Promise<void>;
  close(): void;
};

type StreamLike = {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  write?(data: string | Buffer): unknown;
  destroy?(): unknown;
  end?(): unknown;
};

type ExecLike = {
  start(options: Record<string, unknown>): Promise<StreamLike>;
  resize(options: { h: number; w: number }): Promise<unknown>;
};

type ContainerLike = {
  exec(options: Record<string, unknown>): Promise<ExecLike>;
  inspect(): Promise<{ Config?: { Tty?: boolean } }>;
  attach(options: Record<string, unknown>): Promise<StreamLike>;
};

/**
 * Docker's non-TTY attach stream is framed like logs: [stream, 0, 0, 0,
 * big-endian size, payload]. Frames arrive split across chunks, so keep the
 * remainder until the next chunk. Emits raw payload bytes on channels 1/2.
 */
export function createChannelMux(onData: (channel: 1 | 2, data: Buffer) => void): {
  push(chunk: Buffer): void;
  end(): void;
} {
  let pending: Buffer = Buffer.alloc(0);
  return {
    push(chunk) {
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      for (;;) {
        if (pending.length < 8) return;
        const stream = pending[0];
        const size = pending.readUInt32BE(4);
        if (size > 16 * 1024 * 1024) {
          // A malformed header must not make us wait for gigabytes.
          pending = Buffer.alloc(0);
          return;
        }
        if (pending.length < 8 + size) return;
        const payload = pending.subarray(8, 8 + size);
        pending = pending.subarray(8 + size);
        if (payload.length === 0) continue;
        onData(stream === 2 ? 2 : 1, Buffer.from(payload));
      }
    },
    end() {
      pending = Buffer.alloc(0);
    },
  };
}

/**
 * Ctrl-C in an attached console reaches the server process itself. Drop it
 * unless the user confirmed they meant to stop the server.
 */
export function sanitizeAttachInput(
  data: string,
  confirmed: boolean,
): { data: string; blocked: boolean } {
  if (confirmed || !data.includes('\u0003')) return { data, blocked: false };
  return { data: data.split('\u0003').join(''), blocked: true };
}

export async function openTerminalSession(
  container: ContainerLike,
  mode: TerminalMode,
  handlers: TerminalHandlers,
): Promise<TerminalSession> {
  let finished = false;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    handlers.onEnd(0, mode === 'exec' ? 'shell-ended' : 'container-stopped');
  };
  const fail = (error: unknown): void => {
    if (finished) return;
    finished = true;
    handlers.onError(error);
  };

  let stream: StreamLike;
  let tty = true;
  let exec: ExecLike | null = null;

  if (mode === 'exec') {
    exec = await container.exec({
      Cmd: ['/bin/sh', '-c', 'command -v bash >/dev/null && exec bash || exec sh'],
      AttachStdout: true,
      AttachStderr: true,
      AttachStdin: true,
      Tty: true,
    });
    stream = await exec.start({ hijack: true, stdin: true });
  } else {
    const info = await container.inspect();
    tty = info.Config?.Tty === true;
    stream = await container.attach({
      stream: true,
      stdin: true,
      stdout: true,
      stderr: true,
      hijack: true,
    });
  }

  const mux = tty ? null : createChannelMux((channel, data) => handlers.onData(channel, data));

  stream.on('data', (chunk: unknown) => {
    if (finished) return;
    const bytes = Buffer.isBuffer(chunk)
      ? chunk
      : typeof chunk === 'string'
        ? Buffer.from(chunk)
        : Buffer.from(chunk as Uint8Array);
    if (mux) mux.push(bytes);
    else handlers.onData(1, bytes);
  });
  stream.on('end', () => {
    mux?.end();
    finish();
  });
  stream.on('close', () => {
    mux?.end();
    finish();
  });
  stream.on('error', (error: unknown) => {
    try {
      stream.destroy?.();
    } catch {
      // already gone
    }
    fail(error);
  });

  let closed = false;
  return {
    mode,
    tty,
    canResize: mode === 'exec',
    write(data) {
      if (closed || finished) return;
      stream.write?.(Buffer.from(data, 'utf8'));
    },
    async resize(cols, rows) {
      if (mode !== 'exec' || !exec || closed) return;
      await exec.resize({ h: rows, w: cols });
    },
    close() {
      if (closed) return;
      closed = true;
      finished = true;
      try {
        stream.destroy?.();
      } catch {
        // already gone
      }
    },
  };
}
