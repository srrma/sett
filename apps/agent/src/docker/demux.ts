import { StringDecoder } from 'node:string_decoder';

import type { AppLogLine } from '@hearth/shared';

/**
 * Docker's log stream is framed when the container has no TTY:
 * [stream (1 byte), 0, 0, 0, size (big-endian uint32), payload]. With a TTY it
 * is raw bytes. Getting this wrong is the classic "8 bytes of garbage" bug, so
 * the reader is one place and both the one-shot and the follow path use it.
 */
/** A line is cut at this many characters, so output without newlines cannot grow without end. */
export const MAX_LINE_CHARS = 64 * 1024;

export function createLogDecoder(
  tty: boolean,
  onLine: (line: AppLogLine) => void,
): { push(chunk: Buffer): void; end(): void } {
  const decoders = {
    stdout: new StringDecoder('utf8'),
    stderr: new StringDecoder('utf8'),
  };
  const partial = { stdout: '', stderr: '' };
  let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let remaining = 0;
  let stream: 'stdout' | 'stderr' = 'stdout';

  function drain(which: 'stdout' | 'stderr'): void {
    for (;;) {
      const newline = partial[which].indexOf('\n');
      if (newline < 0) return;
      const line = partial[which].slice(0, newline).replace(/\r$/, '');
      partial[which] = partial[which].slice(newline + 1);
      onLine({ stream: which, text: line });
    }
  }

  function feed(which: 'stdout' | 'stderr', bytes: Buffer): void {
    partial[which] += decoders[which].write(bytes);
    drain(which);
    // A program that prints without ever a newline (a progress bar, a stack
    // trace in one piece) is cut into lines rather than buffered for ever.
    while (partial[which].length > MAX_LINE_CHARS) {
      onLine({ stream: which, text: partial[which].slice(0, MAX_LINE_CHARS) });
      partial[which] = partial[which].slice(MAX_LINE_CHARS);
    }
  }

  function push(chunk: Buffer): void {
    if (tty) {
      feed('stdout', chunk);
      return;
    }

    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
    for (;;) {
      if (remaining === 0) {
        if (pending.length < 8) return;
        const type = pending.readUInt8(0);
        remaining = pending.readUInt32BE(4);
        stream = type === 2 ? 'stderr' : 'stdout';
        pending = pending.subarray(8);
      }
      if (pending.length === 0) return;
      const take = Math.min(remaining, pending.length);
      feed(stream, pending.subarray(0, take));
      pending = pending.subarray(take);
      remaining -= take;
    }
  }

  function end(): void {
    for (const which of ['stdout', 'stderr'] as const) {
      partial[which] += decoders[which].end();
      if (partial[which].length > 0) {
        onLine({ stream: which, text: partial[which].replace(/\r$/, '') });
        partial[which] = '';
      }
    }
  }

  return { push, end };
}

export function demuxDockerLog(buffer: Buffer, tty: boolean): AppLogLine[] {
  const lines: AppLogLine[] = [];
  const decoder = createLogDecoder(tty, (line) => lines.push(line));
  decoder.push(buffer);
  decoder.end();
  return lines;
}
