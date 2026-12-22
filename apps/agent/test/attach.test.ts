import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

import {
  createChannelMux,
  openTerminalSession,
  sanitizeAttachInput,
  type TerminalHandlers,
} from '../src/docker/attach.js';

function frame(stream: 1 | 2, payload: Buffer | string): Buffer {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const header = Buffer.alloc(8);
  header[0] = stream;
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
}

class FakeStream extends EventEmitter {
  written: Buffer[] = [];
  destroyed = false;
  write(data: Buffer | string): void {
    this.written.push(Buffer.from(data));
  }
  destroy(): void {
    this.destroyed = true;
  }
}

function handlers(): TerminalHandlers & { chunks: { channel: number; text: string }[] } {
  const chunks: { channel: number; text: string }[] = [];
  return {
    chunks,
    onData(channel, data) {
      chunks.push({ channel, text: data.toString('utf8') });
    },
    onEnd: vi.fn(),
    onError: vi.fn(),
  };
}

describe('terminal channel mux', () => {
  it('demuxes frames split at every byte boundary', () => {
    const out: { channel: number; text: string }[] = [];
    const mux = createChannelMux((channel, data) =>
      out.push({ channel, text: data.toString('utf8') }),
    );
    const bytes = Buffer.concat([frame(1, 'hello '), frame(2, 'oops'), frame(1, '')]);
    for (const byte of bytes) mux.push(Buffer.from([byte]));
    mux.end();
    expect(out).toEqual([
      { channel: 1, text: 'hello ' },
      { channel: 2, text: 'oops' },
    ]);
  });

  it('combines a split frame and drops a trailing partial frame', () => {
    const out: string[] = [];
    const mux = createChannelMux((_channel, data) => out.push(data.toString()));
    const whole = frame(1, 'hello');
    mux.push(whole.subarray(0, 10));
    mux.push(whole.subarray(10));
    mux.push(frame(1, 'tail').subarray(0, 5));
    mux.end();
    expect(out).toEqual(['hello']);
  });

  it('resets instead of waiting for gigabytes after an absurd header', () => {
    const out: string[] = [];
    const mux = createChannelMux((_channel, data) => out.push(data.toString()));
    mux.push(Buffer.from([1, 0, 0, 0, 0xff, 0xff, 0xff, 0xff]));
    mux.push(frame(1, 'after'));
    mux.end();
    expect(out).toEqual(['after']);
  });
});

describe('ctrl-c guard in attach mode', () => {
  it('drops ctrl-c unless confirmed and keeps other input', () => {
    expect(sanitizeAttachInput('say hi\n', false)).toEqual({ data: 'say hi\n', blocked: false });
    expect(sanitizeAttachInput('ab\u0003cd', false)).toEqual({ data: 'abcd', blocked: true });
    expect(sanitizeAttachInput('ab\u0003cd', true)).toEqual({ data: 'ab\u0003cd', blocked: false });
  });
});

describe('terminal sessions', () => {
  it('opens an exec shell, resizes it and cleans up on close', async () => {
    const stream = new FakeStream();
    const exec = {
      start: vi.fn().mockResolvedValue(stream),
      resize: vi.fn().mockResolvedValue(undefined),
    };
    const container = {
      exec: vi.fn().mockResolvedValue(exec),
      inspect: vi.fn(),
      attach: vi.fn(),
    };
    const h = handlers();
    const session = await openTerminalSession(container, 'exec', h);
    expect(session.tty).toBe(true);
    expect(session.canResize).toBe(true);
    expect(container.exec).toHaveBeenCalledWith(
      expect.objectContaining({ Tty: true, AttachStdin: true }),
    );
    session.write('ls\n');
    expect(stream.written[0]?.toString()).toBe('ls\n');
    await session.resize(120, 32);
    expect(exec.resize).toHaveBeenCalledWith({ h: 32, w: 120 });
    stream.emit('data', Buffer.from('out'));
    expect(h.chunks).toEqual([{ channel: 1, text: 'out' }]);
    session.close();
    expect(stream.destroyed).toBe(true);
    stream.emit('data', Buffer.from('late'));
    expect(h.chunks).toHaveLength(1);
    expect(h.onEnd).not.toHaveBeenCalled();
  });

  it('demuxes attach output when the container has no TTY and ignores resize', async () => {
    const stream = new FakeStream();
    const container = {
      exec: vi.fn(),
      inspect: vi.fn().mockResolvedValue({ Config: { Tty: false } }),
      attach: vi.fn().mockResolvedValue(stream),
    };
    const h = handlers();
    const session = await openTerminalSession(container, 'attach', h);
    expect(session.tty).toBe(false);
    expect(session.canResize).toBe(false);
    await session.resize(100, 30);
    stream.emit('data', Buffer.concat([frame(1, 'out'), frame(2, 'err')]));
    expect(h.chunks).toEqual([
      { channel: 1, text: 'out' },
      { channel: 2, text: 'err' },
    ]);
    stream.emit('end');
    expect(h.onEnd).toHaveBeenCalledWith(0, 'container-stopped');
  });

  it('treats attach TTY output as raw bytes', async () => {
    const stream = new FakeStream();
    const container = {
      exec: vi.fn(),
      inspect: vi.fn().mockResolvedValue({ Config: { Tty: true } }),
      attach: vi.fn().mockResolvedValue(stream),
    };
    const h = handlers();
    const session = await openTerminalSession(container, 'attach', h);
    expect(session.tty).toBe(true);
    stream.emit('data', Buffer.from('raw\0bytes'));
    expect(h.chunks).toEqual([{ channel: 1, text: 'raw\0bytes' }]);
  });
});
