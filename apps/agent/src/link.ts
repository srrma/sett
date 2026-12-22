import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import type { KeyObject } from 'node:crypto';

import { AGENT_PROTOCOL, AGENT_SUBPROTOCOL } from '@hearth/shared';
import { WebSocket } from 'ws';

import {
  HubKeyChangedError,
  HubNotProvenError,
  hubKeyObject,
  loadOrCreateAgentKey,
  pinnedHubKey,
  pinHubKey,
  signNonce,
  spkiBase64,
  verifyNonce,
  type AgentKey,
} from './keys.js';
import { reconnectDelay, createRpcDispatcher, type RpcDispatcher } from './rpc.js';
import type { AgentRuntime } from './runtime.js';

export const HEARTBEAT_MS = 15_000;
/** A hub that opens the socket and never finishes the handshake is given up on. */
export const HANDSHAKE_TIMEOUT_MS = 15_000;

export type AgentLinkState =
  'stopped' | 'connecting' | 'handshaking' | 'connected' | 'unauthorized';

export type AgentLinkOptions = {
  hub: string;
  token: string;
  /** The hub's public key shown in the install command, if one was pinned there. */
  hubKey?: string;
  dataDir: string;
  acceptNewHub?: boolean;
  runtime: () => AgentRuntime;
  log?: (line: string) => void;
  heartbeatMs?: number;
  handshakeTimeoutMs?: number;
  random?: () => number;
  reconnect?: boolean;
  webSocketFactory?: (url: string, options: { headers: Record<string, string> }) => WebSocket;
};

export type AgentLink = {
  start(): void;
  stop(): void;
  state(): AgentLinkState;
  /** Resolves once the next ready frame arrives, or rejects on timeout/stop. */
  waitForReady(timeoutMs?: number): Promise<void>;
  readonly agentKey: AgentKey;
};

function hubUrl(hub: string): string {
  const trimmed = hub.replace(/\/+$/, '');
  if (trimmed.startsWith('https://'))
    return `wss://${trimmed.slice('https://'.length)}/api/v1/agent`;
  if (trimmed.startsWith('http://')) return `ws://${trimmed.slice('http://'.length)}/api/v1/agent`;
  if (trimmed.startsWith('ws://') || trimmed.startsWith('wss://')) return `${trimmed}/api/v1/agent`;
  throw new Error(`Hearth cannot use "${hub}" as a hub address. Use http:// or https://.`);
}

function writePrivate(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, text, { mode: 0o600 });
  chmodSync(path, 0o600);
}

export function createAgentLink(options: AgentLinkOptions): AgentLink {
  const log = options.log ?? ((line: string) => console.log(line));
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
  const random = options.random ?? Math.random;
  const paths = {
    keyDir: `${options.dataDir}/agent`,
    hubPin: `${options.dataDir}/agent/hub.pub`,
    hostToken: `${options.dataDir}/agent/host.token`,
  };
  mkdirSync(paths.keyDir, { recursive: true, mode: 0o700 });
  const agentKey = loadOrCreateAgentKey(paths.keyDir);

  let state: AgentLinkState = 'stopped';
  let stopped = false;
  let socket: WebSocket | null = null;
  let dispatcher: RpcDispatcher | null = null;
  let runtime: AgentRuntime | null = null;
  let heartbeat: NodeJS.Timeout | null = null;
  let retryTimer: NodeJS.Timeout | null = null;
  let attempt = 0;
  let readyAt = 0;
  let activeToken = options.token.trim();
  let triedStoredToken = false;
  let pending: { resolve: () => void; reject: (error: Error) => void; timer: NodeJS.Timeout }[] =
    [];

  function setState(next: AgentLinkState): void {
    state = next;
  }

  function settleReady(error?: Error): void {
    for (const waiter of pending) {
      clearTimeout(waiter.timer);
      if (error) waiter.reject(error);
      else waiter.resolve();
    }
    pending = [];
  }

  function storedToken(): string | null {
    if (!existsSync(paths.hostToken)) return null;
    const stored = readFileSync(paths.hostToken, 'utf8').trim();
    return stored.length > 0 ? stored : null;
  }

  function currentToken(): string {
    return activeToken;
  }

  function storeHostToken(token: string): void {
    activeToken = token;
    writePrivate(paths.hostToken, `${token}\n`);
  }

  function cleanupConnection(): void {
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = null;
    dispatcher?.close();
    dispatcher = null;
    runtime?.dispose();
    runtime = null;
    socket = null;
  }

  function scheduleReconnect(): void {
    if (stopped || options.reconnect === false) return;
    const delay = reconnectDelay(attempt, random);
    attempt += 1;
    log(`Hearth is not reachable right now. Trying again in ${Math.round(delay / 1000)} s.`);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      connect();
    }, delay);
  }

  function connect(): void {
    if (stopped) return;
    setState('connecting');
    let url: string;
    try {
      url = hubUrl(options.hub);
    } catch (error) {
      log(error instanceof Error ? error.message : String(error));
      stopped = true;
      setState('stopped');
      settleReady(error instanceof Error ? error : new Error(String(error)));
      return;
    }

    const headers = {
      'x-hearth-token': currentToken(),
      'x-hearth-agent-key': agentKey.publicKeyBase64,
      'x-hearth-protocol': String(AGENT_PROTOCOL),
    };
    let ws: WebSocket;
    try {
      if (options.webSocketFactory) {
        ws = options.webSocketFactory(url, { headers });
      } else {
        ws = new WebSocket(url, AGENT_SUBPROTOCOL, { headers });
      }
    } catch (error) {
      log(error instanceof Error ? error.message : String(error));
      scheduleReconnect();
      return;
    }
    socket = ws;
    let alive = true;
    let nonce: string | null = null;
    let runtimeInstance: AgentRuntime | null = null;
    let handshakeTimer: NodeJS.Timeout | null = null;

    const onClosed = (): void => {
      if (socket !== ws) return;
      if (handshakeTimer) clearTimeout(handshakeTimer);
      handshakeTimer = null;
      if (readyAt > 0 && Date.now() - readyAt > 30_000) attempt = 0;
      readyAt = 0;
      cleanupConnection();
      settleReady(new Error('The connection to Hearth closed.'));
      if (stopped) {
        if (state !== 'unauthorized') setState('stopped');
        return;
      }
      // A 401 caused by an old stored token switches to it immediately once;
      // any other drop waits out the backoff.
      if (triedStoredToken && state === 'connecting') {
        const fallback = storedToken();
        if (fallback && activeToken === fallback) {
          // Consume the flag: if this attempt also fails, back off like any other.
          triedStoredToken = false;
          connect();
          return;
        }
      }
      setState('connecting');
      scheduleReconnect();
    };

    ws.on('unexpected-response', (_request, response) => {
      if (handshakeTimer) clearTimeout(handshakeTimer);
      if (response.statusCode === 401) {
        const fallback = storedToken();
        if (fallback && fallback !== activeToken && !triedStoredToken) {
          triedStoredToken = true;
          activeToken = fallback;
          response.resume();
          ws.terminate();
          return;
        }
        log('Hearth refused this machine (401). Add the machine again to get a new token.');
        stopped = true;
        setState('unauthorized');
        settleReady(new Error('Hearth refused this machine (401).'));
        response.resume();
        ws.terminate();
      } else {
        log(`Hearth answered with status ${response.statusCode}.`);
        response.resume();
        ws.terminate();
      }
    });

    ws.on('open', () => {
      if (stopped || socket !== ws) return;
      setState('handshaking');
      alive = true;
      heartbeat = setInterval(() => {
        if (!alive) {
          ws.terminate();
          return;
        }
        alive = false;
        try {
          ws.ping();
        } catch {
          ws.terminate();
        }
      }, heartbeatMs);
      heartbeat.unref?.();
      // A hub that sends no challenge, or never answers the auth frame, must
      // not leave this agent waiting on one socket for good.
      handshakeTimer = setTimeout(() => {
        if (socket === ws && state === 'handshaking') ws.terminate();
      }, handshakeTimeoutMs);
      handshakeTimer.unref?.();
    });

    ws.on('pong', () => {
      alive = true;
    });

    ws.on('message', (data, isBinary) => {
      if (socket !== ws) return;
      if (state === 'connected' && dispatcher) {
        dispatcher.handleMessage(isBinary ? Buffer.from(data as Buffer) : data.toString());
        return;
      }
      if (isBinary) return;
      void handleHandshakeText(data.toString()).catch((error: unknown) => {
        log(error instanceof Error ? error.message : String(error));
        if (error instanceof HubKeyChangedError || error instanceof HubNotProvenError) {
          // Not retried: nothing changes by trying again.
          stopped = true;
          setState('unauthorized');
          settleReady(error instanceof Error ? error : new Error(String(error)));
        }
        ws.close();
      });
    });

    async function handleHandshakeText(text: string): Promise<void> {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return;
      }
      const frame = parsed as {
        type?: string;
        nonce?: string;
        hubKey?: string;
        signature?: string;
        hostId?: string;
        protocol?: number;
        hostToken?: string;
      };
      if (frame.type === 'challenge') {
        if (typeof frame.nonce !== 'string' || typeof frame.hubKey !== 'string') {
          throw new Error('Hearth sent an incomplete challenge.');
        }
        if (runtimeInstance) throw new Error('Hearth sent a second challenge.');
        // The key this agent already trusts: the one from the install command,
        // or else the one pinned on first sight.
        let trusted: KeyObject | null = null;
        if (options.hubKey && options.acceptNewHub !== true) {
          const expected = hubKeyObject(options.hubKey);
          if (spkiBase64(expected) !== spkiBase64(hubKeyObject(frame.hubKey))) {
            throw new HubKeyChangedError();
          }
          trusted = expected;
        } else if (pinnedHubKey(paths.hubPin) === frame.hubKey) {
          trusted = hubKeyObject(frame.hubKey);
        }
        // Matching the key is not proof: a public key can be copied into any
        // challenge, and only the holder of the private key can sign it.
        const signature = typeof frame.signature === 'string' ? frame.signature : '';
        const proven = trusted
          ? verifyNonce(trusted, frame.nonce, signature)
          : signature === '' || verifyNonce(hubKeyObject(frame.hubKey), frame.nonce, signature);
        if (!proven) throw new HubNotProvenError();
        pinHubKey(paths.hubPin, frame.hubKey, options.acceptNewHub === true);
        nonce = frame.nonce;
        runtimeInstance = options.runtime();
        runtime = runtimeInstance;
        const host = await runtimeInstance.metadata();
        if (socket !== ws) return;
        const auth = {
          type: 'auth',
          nonce,
          signature: signNonce(agentKey.privateKey, nonce),
          host,
        };
        ws.send(JSON.stringify(auth));
        return;
      }
      if (frame.type === 'ready') {
        if (!nonce || !runtimeInstance) throw new Error('Hearth sent ready before the handshake.');
        if (frame.protocol !== AGENT_PROTOCOL) {
          throw new Error(
            `This agent speaks protocol ${AGENT_PROTOCOL}, but Hearth answered with ${String(frame.protocol)}. Update one of them.`,
          );
        }
        if (handshakeTimer) clearTimeout(handshakeTimer);
        handshakeTimer = null;
        if (typeof frame.hostToken === 'string' && frame.hostToken.length > 0) {
          storeHostToken(frame.hostToken);
        }
        readyAt = Date.now();
        attempt = 0;
        if (retryTimer) {
          clearTimeout(retryTimer);
          retryTimer = null;
        }
        const dispatcherInstance = createRpcDispatcher({
          handlers: runtimeInstance.handlers,
          longRunning: runtimeInstance.longRunning,
          sendText: (payload) => {
            if (ws.readyState === WebSocket.OPEN) ws.send(payload);
          },
          sendBinary: (payload) => {
            if (ws.readyState === WebSocket.OPEN) ws.send(payload);
          },
          bufferedAmount: () => ws.bufferedAmount,
        });
        dispatcher = dispatcherInstance;
        setState('connected');
        settleReady();
        return;
      }
      throw new Error('Hearth sent an unexpected handshake message.');
    }

    ws.on('close', onClosed);
    ws.on('error', (error) => {
      if (state === 'connected') log(`Connection error: ${error.message}`);
      // `close` follows and carries the reconnect.
    });
  }

  return {
    agentKey,
    start() {
      if (state !== 'stopped' && state !== 'unauthorized') return;
      stopped = false;
      triedStoredToken = false;
      setState('connecting');
      connect();
    },
    stop() {
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      const ws = socket;
      cleanupConnection();
      setState('stopped');
      settleReady(new Error('Agent stopped.'));
      ws?.close();
    },
    state() {
      return state;
    },
    waitForReady(timeoutMs = 5000) {
      if (state === 'connected') return Promise.resolve();
      if (stopped) return Promise.reject(new Error('Agent stopped.'));
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending = pending.filter((entry) => entry.timer !== timer);
          reject(new Error('Timed out waiting for Hearth.'));
        }, timeoutMs);
        timer.unref?.();
        pending.push({ resolve, reject, timer });
      });
    },
  };
}

export { verifyNonce };
