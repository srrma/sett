import { z } from 'zod';

/**
 * Terminal, log and game-console panes. Control messages are JSON text frames;
 * output is a binary frame whose first four bytes are a little-endian channel
 * id, so several streams can share one socket.
 */
export const STREAM_CHANNEL_ID_BYTES = 4;

export const streamClientFrameSchema = z.discriminatedUnion('t', [
  z.object({
    t: z.literal('resize'),
    cols: z.number().int().positive(),
    rows: z.number().int().positive(),
  }),
  z.object({ t: z.literal('in'), d: z.string(), confirm: z.boolean().optional() }),
  z.object({ t: z.literal('command'), d: z.string() }),
  z.object({ t: z.literal('close') }),
]);

export const streamServerFrameSchema = z.discriminatedUnion('t', [
  z.object({
    t: z.literal('ready'),
    channel: z.number().int(),
    mode: z.enum(['stdin', 'rcon', 'log']),
    echo: z.boolean(),
  }),
  z.object({ t: z.literal('out'), d: z.string() }),
  z.object({ t: z.literal('info'), d: z.string() }),
  z.object({ t: z.literal('error'), code: z.string(), message: z.string() }),
  z.object({ t: z.literal('exit'), code: z.number().int(), reason: z.string() }),
  z.object({ t: z.literal('pong') }),
]);

export type StreamClientFrame = z.infer<typeof streamClientFrameSchema>;
export type StreamServerFrame = z.infer<typeof streamServerFrameSchema>;

const UINT32_MAX = 0xffffffff;

export function encodeStreamFrame(channelId: number, data: Uint8Array): Uint8Array {
  if (!Number.isInteger(channelId) || channelId < 0 || channelId > UINT32_MAX) {
    throw new RangeError(`channel id must be a uint32, received ${channelId}`);
  }
  const frame = new Uint8Array(STREAM_CHANNEL_ID_BYTES + data.length);
  new DataView(frame.buffer).setUint32(0, channelId, true);
  frame.set(data, STREAM_CHANNEL_ID_BYTES);
  return frame;
}

export function decodeStreamFrame(frame: Uint8Array): { channelId: number; data: Uint8Array } {
  if (frame.length < STREAM_CHANNEL_ID_BYTES) {
    throw new RangeError(
      `a stream frame is at least ${STREAM_CHANNEL_ID_BYTES} bytes, received ${frame.length}`,
    );
  }
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  return {
    channelId: view.getUint32(0, true),
    data: frame.subarray(STREAM_CHANNEL_ID_BYTES),
  };
}
