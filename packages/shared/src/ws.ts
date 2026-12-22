import { z } from 'zod';

import { appHealthSchema, appStateSchema, hostStatusSchema } from './api.js';
import { metricSampleSchema } from './metrics.js';

/**
 * The browser event bus, server to client only. Every frame carries a monotonic
 * `seq` so a client that sees a gap knows to refetch rather than trust its state.
 */
const seq = z.number().int().nonnegative();

export const wsEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello'), seq, serverTime: z.number().int() }),
  z.object({
    type: z.literal('host.status'),
    seq,
    hostId: z.string(),
    status: hostStatusSchema,
    lastSeen: z.number().int(),
  }),
  z.object({
    type: z.literal('host.metrics'),
    seq,
    hostId: z.string(),
    sample: metricSampleSchema,
  }),
  z.object({
    type: z.literal('app.state'),
    seq,
    hostId: z.string(),
    appId: z.string(),
    state: appStateSchema,
    health: appHealthSchema.optional(),
  }),
  z.object({
    type: z.literal('stack.state'),
    seq,
    stackId: z.string(),
    running: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('game.state'),
    seq,
    gameId: z.string(),
    state: z.string(),
    players: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('alert'),
    seq,
    ruleId: z.string(),
    active: z.boolean(),
    message: z.string(),
  }),
  z.object({
    type: z.literal('job'),
    seq,
    jobId: z.string(),
    state: z.string(),
    progress: z.number().min(0).max(1),
  }),
  z.object({
    type: z.literal('notice'),
    seq,
    level: z.enum(['info', 'warn', 'error']),
    code: z.string(),
    message: z.string(),
  }),
]);

export type WsEvent = z.infer<typeof wsEventSchema>;

/** A client may narrow the stream; host.metrics is opt-in. */
export const wsClientFrameSchema = z.object({
  type: z.literal('subscribe'),
  topics: z.array(z.string()),
});

export type WsClientFrame = z.infer<typeof wsClientFrameSchema>;
