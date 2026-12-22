import { z } from 'zod';

import { AGENT_PROTOCOL } from './version.js';

/**
 * The agent link: a pairing handshake, then JSON-RPC 2.0 for control and binary
 * channel frames for streams (see stream.ts).
 */
export const JSONRPC_VERSION = '2.0' as const;

export const RPC_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  UPSTREAM_FAILURE: -32000,
  FORBIDDEN: -32001,
  NOT_FOUND: -32002,
  CONFLICT: -32003,
  INSUFFICIENT_DISK: -32004,
} as const;

const rpcIdSchema = z.union([z.string(), z.number()]);

export const rpcRequestSchema = z.object({
  jsonrpc: z.literal(JSONRPC_VERSION),
  id: rpcIdSchema,
  method: z.string().min(1),
  params: z.unknown().optional(),
});

export const rpcNotificationSchema = z.object({
  jsonrpc: z.literal(JSONRPC_VERSION),
  method: z.string().min(1),
  params: z.unknown().optional(),
});

export const rpcSuccessSchema = z.object({
  jsonrpc: z.literal(JSONRPC_VERSION),
  id: z.union([rpcIdSchema, z.null()]),
  result: z.unknown(),
});

export const rpcErrorSchema = z.object({
  jsonrpc: z.literal(JSONRPC_VERSION),
  id: z.union([rpcIdSchema, z.null()]),
  error: z.object({
    code: z.number().int(),
    message: z.string(),
    data: z.unknown().optional(),
  }),
});

export const rpcResponseSchema = z.union([rpcSuccessSchema, rpcErrorSchema]);

export const rpcMessageSchema = z.union([
  rpcRequestSchema,
  rpcNotificationSchema,
  rpcResponseSchema,
]);

export type RpcRequest = z.infer<typeof rpcRequestSchema>;
export type RpcNotification = z.infer<typeof rpcNotificationSchema>;
export type RpcSuccess = z.infer<typeof rpcSuccessSchema>;
export type RpcError = z.infer<typeof rpcErrorSchema>;
export type RpcResponse = z.infer<typeof rpcResponseSchema>;
export type RpcMessage = z.infer<typeof rpcMessageSchema>;

export const AGENT_SUBPROTOCOL = 'hearth-agent.v1';

/** What `host.info` returns, and what an agent sends when it pairs. */
export const hostInfoSchema = z.object({
  os: z.string(),
  kernel: z.string(),
  arch: z.string(),
  cpuModel: z.string(),
  cores: z.number().int().positive(),
  memTotal: z.number().nonnegative(),
  dockerVersion: z.string(),
  composeVersion: z.string(),
  hostname: z.string(),
});

export type HostInfo = z.infer<typeof hostInfoSchema>;

/**
 * The challenge carries the hub's signature over the nonce. It is optional
 * here only so that an agent on first contact still understands an older hub;
 * an agent that already trusts a hub key refuses a challenge without one.
 */
export const agentHandshakeSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('challenge'),
    nonce: z.string(),
    hubKey: z.string(),
    signature: z.string().optional(),
  }),
  z.object({
    type: z.literal('auth'),
    nonce: z.string(),
    signature: z.string(),
    host: hostInfoSchema,
  }),
  z.object({
    type: z.literal('ready'),
    hostId: z.string(),
    protocol: z.literal(AGENT_PROTOCOL),
    serverTime: z.number().int(),
    hostToken: z.string().optional(),
  }),
]);

export type AgentHandshake = z.infer<typeof agentHandshakeSchema>;

/**
 * Stream control frames travel as JSON text beside JSON-RPC on an agent link.
 * Data is a binary frame whose first four bytes are the channel id.
 */
export const agentChannelClientFrameSchema = z.discriminatedUnion('t', [
  z.object({
    t: z.literal('resize'),
    channel: z.number().int().nonnegative(),
    cols: z.number().int().positive(),
    rows: z.number().int().positive(),
  }),
  z.object({
    t: z.literal('in'),
    channel: z.number().int().nonnegative(),
    d: z.string(),
    confirm: z.boolean().optional(),
  }),
  z.object({ t: z.literal('end'), channel: z.number().int().nonnegative() }),
  z.object({ t: z.literal('close'), channel: z.number().int().nonnegative() }),
]);

export const agentChannelServerFrameSchema = z.discriminatedUnion('t', [
  z.object({
    t: z.literal('ready'),
    channel: z.number().int().nonnegative(),
    mode: z.enum(['stdin', 'rcon', 'log']),
    echo: z.boolean(),
  }),
  z.object({ t: z.literal('out'), channel: z.number().int().nonnegative(), d: z.string() }),
  z.object({ t: z.literal('info'), channel: z.number().int().nonnegative(), d: z.string() }),
  z.object({
    t: z.literal('line'),
    channel: z.number().int().nonnegative(),
    stream: z.enum(['stdout', 'stderr']),
    text: z.string(),
  }),
  z.object({
    t: z.literal('error'),
    channel: z.number().int().nonnegative(),
    code: z.string(),
    message: z.string(),
  }),
  z.object({
    t: z.literal('exit'),
    channel: z.number().int().nonnegative(),
    code: z.number().int(),
    reason: z.string(),
  }),
]);

export type AgentChannelClientFrame = z.infer<typeof agentChannelClientFrameSchema>;
export type AgentChannelServerFrame = z.infer<typeof agentChannelServerFrameSchema>;

export const rpcCancelSchema = z.object({
  jsonrpc: z.literal(JSONRPC_VERSION),
  method: z.literal('$/cancel'),
  params: z.object({ id: rpcIdSchema }),
});
