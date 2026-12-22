import { randomBytes } from 'node:crypto';

import {
  AGENT_PROTOCOL,
  agentHandshakeSchema,
  hostInfoSchema,
  type HostInfo,
} from '@hearth/shared';
import { eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { WebSocket } from 'ws';

import type { AppDatabase } from '../db/index.js';
import { pairingTokens } from '../db/schema.js';
import { randomToken } from '../ids.js';
import {
  parseAgentPublicKey,
  signNonce,
  verifyAgentNonce,
  type HubKey,
} from '../security/agent-keys.js';
import { hashToken } from '../security/sessions.js';
import { writeAudit } from '../services/audit-service.js';
import type { EventBus } from '../services/event-bus.js';
import {
  createAgentHost,
  findHostByHostTokenHash,
  getHost,
  updateHostMetadata,
} from '../services/host-service.js';
import { markHostDisconnected, setHostStatusWithEvent } from '../services/offline-monitor.js';
import { consumePairingToken, findPairingToken } from '../services/pairing-service.js';
import type { HostRegistry } from '../transport/registry.js';
import { createRemoteAgentClient } from '../transport/remote.js';
import { createRpcConnection, type RpcConnection } from '../transport/rpc.js';

type AgentAuthInfo =
  | { mode: 'host'; hostId: string; publicKeyBase64: string }
  | { mode: 'pairing'; tokenHash: string; name: string | null; publicKeyBase64: string };

type LiveConnection = {
  hostId: string;
  socket: WebSocket;
  rpc: RpcConnection;
  replaced: boolean;
};

export type AgentHubOptions = {
  db: AppDatabase;
  events: EventBus;
  registry: HostRegistry;
  hubKey: HubKey;
  /** How long core waits for a remote answer; 30 s unless a test says otherwise. */
  rpcTimeoutMs?: number;
  log?: (message: string, error?: unknown) => void;
};

export type AgentHub = {
  registerRoutes(app: FastifyInstance): void;
  disconnectHost(hostId: string): void;
  closeAll(): void;
  connectionCount(): number;
};

function headerValue(request: FastifyRequest, name: string): string | undefined {
  const value = request.headers[name];
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) return value[0]?.trim();
  return undefined;
}

function toHostMetadata(info: HostInfo) {
  return {
    os: info.os,
    kernel: info.kernel,
    arch: info.arch,
    cpuModel: info.cpuModel,
    cores: info.cores,
    memTotal: info.memTotal,
    dockerVersion: info.dockerVersion,
    composeVersion: info.composeVersion,
    hostname: info.hostname,
  };
}

export function createAgentHub(options: AgentHubOptions): AgentHub {
  const { db, events, registry, hubKey } = options;
  const connections = new Map<string, LiveConnection>();
  const pendingAuth = new WeakMap<FastifyRequest, AgentAuthInfo>();

  function log(message: string, error?: unknown): void {
    if (options.log) options.log(message, error);
    else if (error) console.error(message, error);
  }

  function closeConnection(hostId: string): void {
    const live = connections.get(hostId);
    if (!live) {
      registry.remove(hostId);
      return;
    }
    connections.delete(hostId);
    live.replaced = true;
    live.rpc.close('host disconnected');
    try {
      live.socket.close(1000, 'host removed');
    } catch {
      live.socket.terminate();
    }
    registry.remove(hostId);
  }

  async function handleSocket(socket: WebSocket, request: FastifyRequest): Promise<void> {
    const authInfo = pendingAuth.get(request);
    pendingAuth.delete(request);
    if (!authInfo) {
      socket.close(4401, 'not accepted');
      return;
    }
    const nonce = randomBytes(32).toString('base64');
    const sendJson = (value: unknown): void => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value));
    };
    // The key is public, so naming it proves nothing: the signature over our
    // own nonce is what shows the peer holds the private half.
    sendJson({
      type: 'challenge',
      nonce,
      hubKey: hubKey.publicKeySsh,
      signature: signNonce(hubKey.privateKey, nonce),
    });

    let live: LiveConnection | null = null;
    let alive = true;
    let heartbeat: NodeJS.Timeout | null = null;
    let handshakeTimer: NodeJS.Timeout | null = setTimeout(() => {
      socket.close(4401, 'handshake timed out');
    }, 15_000);
    handshakeTimer.unref?.();
    socket.on('pong', () => {
      alive = true;
    });

    const onMessage = (raw: unknown, isBinary: boolean): void => {
      const data = Buffer.isBuffer(raw)
        ? raw
        : raw instanceof ArrayBuffer
          ? Buffer.from(raw)
          : Array.isArray(raw)
            ? Buffer.concat(raw as Buffer[])
            : Buffer.from(String(raw));
      if (live) {
        live.rpc.handleMessage(isBinary ? data : data.toString('utf8'));
        return;
      }
      if (isBinary) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString('utf8'));
      } catch {
        socket.close(4401, 'bad handshake');
        return;
      }
      const auth = agentHandshakeSchema.safeParse(parsed);
      if (!auth.success || auth.data.type !== 'auth' || auth.data.nonce !== nonce) {
        socket.close(4401, 'bad handshake');
        return;
      }
      const publicKey = parseAgentPublicKey(authInfo.publicKeyBase64);
      if (!publicKey || !verifyAgentNonce(publicKey, nonce, auth.data.signature)) {
        socket.close(4401, 'bad signature');
        return;
      }
      const hostInfo = hostInfoSchema.safeParse(auth.data.host);
      if (!hostInfo.success) {
        socket.close(4401, 'bad host info');
        return;
      }
      if (handshakeTimer) clearTimeout(handshakeTimer);
      handshakeTimer = null;

      let hostId: string;
      let hostToken: string | undefined;
      if (authInfo.mode === 'host') {
        const existing = getHost(db, authInfo.hostId);
        if (!existing) {
          socket.close(4404, 'host removed');
          return;
        }
        hostId = existing.id;
        updateHostMetadata(db, hostId, toHostMetadata(hostInfo.data));
      } else {
        const current = db
          .select()
          .from(pairingTokens)
          .where(eq(pairingTokens.tokenHash, authInfo.tokenHash))
          .get();
        if (!current || current.expiresAt <= Date.now()) {
          consumePairingToken(db, authInfo.tokenHash);
          socket.close(4401, 'token expired');
          return;
        }
        hostToken = randomToken(32);
        // Taken before anything is made with it, so a token can never found two hosts.
        if (!consumePairingToken(db, authInfo.tokenHash)) {
          socket.close(4401, 'token used');
          return;
        }
        const created = createAgentHost(db, {
          name: current.name ?? authInfo.name,
          metadata: toHostMetadata(hostInfo.data),
          agentPublicKey: authInfo.publicKeyBase64,
          hostTokenHash: hashToken(hostToken),
          protocolVersion: String(AGENT_PROTOCOL),
        });
        hostId = created.id;
        writeAudit(db, {
          action: 'host.pair',
          hostId,
          target: created.name,
          detail: { hostId, protocol: String(AGENT_PROTOCOL) },
          ip: request.ip,
        });
      }

      const previous = connections.get(hostId);
      if (previous) {
        previous.replaced = true;
        connections.delete(hostId);
        previous.rpc.close('replaced by a new connection');
        try {
          previous.socket.close(1000, 'replaced');
        } catch {
          previous.socket.terminate();
        }
      }

      const rpc = createRpcConnection({
        sendText: (text) => {
          if (socket.readyState === WebSocket.OPEN) socket.send(text);
        },
        sendBinary: (frame) => {
          if (socket.readyState === WebSocket.OPEN) socket.send(frame);
        },
        ...(options.rpcTimeoutMs ? { timeoutMs: options.rpcTimeoutMs } : {}),
      });
      const client = createRemoteAgentClient(rpc);
      live = { hostId, socket, rpc, replaced: false };
      connections.set(hostId, live);
      alive = true;
      heartbeat = setInterval(() => {
        if (!alive) {
          socket.terminate();
          return;
        }
        alive = false;
        try {
          socket.ping();
        } catch {
          socket.terminate();
        }
      }, 15_000);
      heartbeat.unref?.();
      sendJson({
        type: 'ready',
        hostId,
        protocol: AGENT_PROTOCOL,
        serverTime: Date.now(),
        ...(hostToken ? { hostToken } : {}),
      });
      registry.registerRemote({
        hostId,
        client,
        onError: (error) => log('remote host call failed', error),
      });
      setHostStatusWithEvent(db, events, hostId, 'online', Date.now());
    };

    socket.on('message', onMessage);
    socket.on('error', () => {
      // close follows
    });
    socket.on('close', () => {
      if (handshakeTimer) clearTimeout(handshakeTimer);
      if (heartbeat) clearInterval(heartbeat);
      if (!live) return;
      const ended = live;
      if (connections.get(ended.hostId)?.socket === socket) {
        connections.delete(ended.hostId);
      }
      ended.rpc.close('agent socket closed');
      if (ended.replaced) return;
      const host = getHost(db, ended.hostId);
      if (!host) return;
      registry.disconnect(ended.hostId);
      markHostDisconnected(db, events, ended.hostId, host.lastSeenAt);
    });
  }

  return {
    registerRoutes(app) {
      app.get(
        '/api/v1/agent',
        {
          websocket: true,
          preValidation: async (request, reply) => {
            const token = headerValue(request, 'x-hearth-token');
            const key = headerValue(request, 'x-hearth-agent-key');
            const protocol = headerValue(request, 'x-hearth-protocol');
            const reject = () =>
              reply.code(401).send({
                error: {
                  code: 'UNAUTHENTICATED',
                  message: 'Hearth did not accept that machine token. Add the machine again.',
                  requestId: String(request.id),
                },
              });
            if (!token || !key || protocol !== String(AGENT_PROTOCOL)) return reject();
            if (!parseAgentPublicKey(key)) return reject();

            const host = findHostByHostTokenHash(db, hashToken(token));
            if (host) {
              if (!host.agentPublicKey || host.agentPublicKey !== key) return reject();
              pendingAuth.set(request, {
                mode: 'host',
                hostId: host.id,
                publicKeyBase64: key,
              });
              return;
            }
            const pairing = findPairingToken(db, token);
            if (!pairing) return reject();
            pendingAuth.set(request, {
              mode: 'pairing',
              tokenHash: pairing.tokenHash,
              name: pairing.name,
              publicKeyBase64: key,
            });
          },
        },
        (socket, request) => {
          void handleSocket(socket, request).catch((error: unknown) => {
            log('agent connection failed', error);
            try {
              socket.close(1011, 'agent failed');
            } catch {
              // already closed
            }
          });
        },
      );
    },

    disconnectHost(hostId) {
      closeConnection(hostId);
    },

    closeAll() {
      for (const hostId of [...connections.keys()]) closeConnection(hostId);
      connections.clear();
    },

    connectionCount() {
      return connections.size;
    },
  };
}
