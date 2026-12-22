import { describe, expect, it } from 'vitest';

import type { StreamClientFrame, StreamServerFrame } from '../src/stream.js';
import {
  decodeStreamFrame,
  encodeStreamFrame,
  streamClientFrameSchema,
  streamServerFrameSchema,
} from '../src/stream.js';
import { expectRoundTrip } from './support.js';

const clientFrames: StreamClientFrame[] = [
  { t: 'resize', cols: 120, rows: 32 },
  { t: 'in', d: 'say hello\n' },
  { t: 'command', d: 'list' },
  { t: 'close' },
];

const serverFrames: StreamServerFrame[] = [
  { t: 'ready', channel: 1, mode: 'stdin', echo: true },
  { t: 'out', d: '[12:00:01] Done (1.2s)!\r\n' },
  { t: 'info', d: 'Attached to app "minecraft".' },
  { t: 'error', code: 'APP_NOT_RUNNING', message: 'That app is not running.' },
  { t: 'exit', code: 0, reason: 'container-stopped' },
  { t: 'pong' },
];

describe('stream control frames', () => {
  it('round-trips every client frame', () => {
    for (const frame of clientFrames) {
      expectRoundTrip(streamClientFrameSchema, frame);
    }
  });

  it('round-trips every server frame', () => {
    for (const frame of serverFrames) {
      expectRoundTrip(streamServerFrameSchema, frame);
    }
  });
});

describe('binary stream frame', () => {
  it('round-trips the channel id and the payload bytes', () => {
    const payload = new TextEncoder().encode('hello');
    const frame = encodeStreamFrame(7, payload);
    expect(frame.length).toBe(4 + payload.length);

    const decoded = decodeStreamFrame(frame);
    expect(decoded.channelId).toBe(7);
    expect(Array.from(decoded.data)).toEqual(Array.from(payload));
    expect(new TextDecoder().decode(decoded.data)).toBe('hello');
  });

  it('round-trips the boundary channel ids', () => {
    for (const id of [0, 1, 0xffffffff]) {
      expect(decodeStreamFrame(encodeStreamFrame(id, new Uint8Array([1]))).channelId).toBe(id);
    }
  });

  it('decodes a frame that is a view into a larger buffer', () => {
    const frame = encodeStreamFrame(3, new TextEncoder().encode('ab'));
    const buffer = new Uint8Array(frame.length + 6);
    buffer.set(frame, 2);
    const decoded = decodeStreamFrame(buffer.subarray(2, 2 + frame.length));
    expect(decoded.channelId).toBe(3);
    expect(new TextDecoder().decode(decoded.data)).toBe('ab');
  });

  it('rejects a frame shorter than the channel id', () => {
    expect(() => decodeStreamFrame(new Uint8Array([1, 2, 3]))).toThrow(RangeError);
  });

  it('rejects a channel id outside uint32', () => {
    for (const id of [-1, 1.5, 0x100000000]) {
      expect(() => encodeStreamFrame(id, new Uint8Array())).toThrow(RangeError);
    }
  });
});
