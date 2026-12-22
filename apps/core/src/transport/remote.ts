import type {
  ContainerDetail,
  ContainerStat,
  ContainerSummary,
  FollowHandlers,
  LogOptions,
  TerminalHandlers,
  TerminalMode,
  TerminalSession,
} from '@hearth/agent/docker';
import {
  RPC_ERROR_CODES,
  type AppLogLine,
  type HostInfo,
  type MetricSample,
  type PortUse,
} from '@hearth/shared';

import type { RpcConnection } from './rpc.js';
import { AgentOfflineError, RpcRemoteError } from './rpc.js';
import type { AgentClient } from './types.js';

/** The most text a remote read asks for, so the reply stays under the message limit. */
export const REMOTE_READ_BYTES = 128 * 1024;

function errorFromFrame(code: string, message: string): Error {
  if (code === 'DOCKER_UNREACHABLE') {
    const error = new Error(message) as Error & { code?: string };
    error.code = 'DOCKER_UNREACHABLE';
    return error;
  }
  return new Error(message);
}

export function createRemoteAgentClient(connection: RpcConnection): AgentClient {
  function requireConnection(): void {
    if (!connection.isOpen()) throw new AgentOfflineError();
  }

  return {
    async hostInfo() {
      requireConnection();
      return connection.request<HostInfo>('host.info');
    },

    async statsOnce() {
      requireConnection();
      const sample = await connection.request<MetricSample>('host.statsOnce');
      return sample;
    },

    async ping() {
      if (!connection.isOpen()) return { ok: false, error: 'not connected' };
      try {
        await connection.request('host.info', undefined, { timeoutMs: 5_000 });
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },

    async dockerPing() {
      if (!connection.isOpen()) return { ok: false, error: 'not connected' };
      try {
        return await connection.request<{ ok: boolean; error?: string }>('docker.ping');
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },

    async listApps() {
      requireConnection();
      return connection.request<ContainerSummary[]>('apps.list', { all: true });
    },

    async inspectApp(id) {
      requireConnection();
      return connection.request<ContainerDetail>('apps.inspect', { id });
    },

    async startApp(id) {
      requireConnection();
      await connection.request('apps.start', { id });
    },

    async stopApp(id, timeoutSeconds) {
      requireConnection();
      await connection.request('apps.stop', { id, timeoutSeconds });
    },

    async restartApp(id, timeoutSeconds) {
      requireConnection();
      await connection.request('apps.restart', { id, timeoutSeconds });
    },

    async pauseApp(id) {
      requireConnection();
      await connection.request('apps.pause', { id });
    },

    async unpauseApp(id) {
      requireConnection();
      await connection.request('apps.unpause', { id });
    },

    async removeApp(id, force) {
      requireConnection();
      await connection.request('apps.remove', { id, force });
    },

    async appLogs(id, options: LogOptions = {}) {
      requireConnection();
      const lines: AppLogLine[] = [];
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (error?: Error): void => {
          if (settled) return;
          settled = true;
          if (error) reject(error);
          else resolve();
        };
        void connection
          .openChannel(
            'apps.logs',
            { id, tail: options.tail ?? 200, follow: false },
            {
              onFrame(frame) {
                if (frame.t === 'line') {
                  lines.push({ stream: frame.stream, text: frame.text });
                } else if (frame.t === 'error') {
                  finish(errorFromFrame(frame.code, frame.message));
                } else if (frame.t === 'exit') {
                  finish();
                }
              },
              onClose(code, reason) {
                if (code === 0) finish();
                else finish(new Error(reason));
              },
            },
          )
          .catch((error: unknown) => {
            finish(error instanceof Error ? error : new Error(String(error)));
          });
      });
      return lines;
    },

    async followAppLogs(id, options: LogOptions, handlers: FollowHandlers) {
      requireConnection();
      let ended = false;
      const end = (): void => {
        if (ended) return;
        ended = true;
        handlers.onEnd();
      };
      const fail = (error: unknown): void => {
        if (ended) return;
        ended = true;
        handlers.onError(error);
      };
      const channel = await connection.openChannel(
        'apps.logs',
        { id, tail: options.tail ?? 200, follow: true },
        {
          onFrame(frame) {
            if (frame.t === 'line') {
              handlers.onLine({ stream: frame.stream, text: frame.text });
            } else if (frame.t === 'error') {
              fail(errorFromFrame(frame.code, frame.message));
            } else if (frame.t === 'exit') {
              end();
            }
          },
          onClose(code, reason) {
            if (code === 0) end();
            else fail(new Error(reason));
          },
        },
      );
      return {
        stop() {
          if (ended) return;
          ended = true;
          channel.close();
        },
      };
    },

    async appStats(id) {
      requireConnection();
      return connection.request<ContainerStat>('apps.stats', { id, once: true });
    },

    async openTerminalApp(id, mode: TerminalMode, handlers: TerminalHandlers) {
      requireConnection();
      const method = mode === 'attach' ? 'apps.attach' : 'apps.exec';
      const params =
        mode === 'attach'
          ? { id, mode: 'stdin' }
          : {
              id,
              cmd: ['/bin/sh', '-c', 'command -v bash >/dev/null && exec bash || exec sh'],
              tty: true,
            };
      let ended = false;
      const finish = (code: number, reason: string): void => {
        if (ended) return;
        ended = true;
        handlers.onEnd(code, reason);
      };
      const channel = await connection.openChannel(method, params, {
        onData(data) {
          handlers.onData(1, data);
        },
        onFrame(frame) {
          if (frame.t === 'error') {
            handlers.onError(errorFromFrame(frame.code, frame.message));
          } else if (frame.t === 'exit') {
            finish(frame.code, frame.reason);
          }
        },
        onClose(code, reason) {
          finish(code, reason);
        },
      });
      const session: TerminalSession = {
        mode,
        tty: true,
        canResize: mode === 'exec',
        write(data) {
          if (ended) return;
          channel.sendInput(Buffer.from(data, 'utf8'));
        },
        async resize(cols, rows) {
          if (ended || mode !== 'exec') return;
          channel.resize(cols, rows);
        },
        close() {
          if (ended) return;
          ended = true;
          channel.close();
        },
      };
      return session;
    },

    async listeningPorts() {
      requireConnection();
      const result = await connection.request<{
        used?: { port: number; proto: 'tcp' | 'udp'; appId?: string | null }[];
      }>('net.ports');
      const ports: PortUse[] = [];
      for (const entry of result.used ?? []) {
        if (typeof entry.port === 'number' && (entry.proto === 'tcp' || entry.proto === 'udp')) {
          ports.push({ port: entry.port, proto: entry.proto });
        }
      }
      return ports.sort((a, b) => a.port - b.port || a.proto.localeCompare(b.proto));
    },

    async sendConsoleInput(id, data) {
      requireConnection();
      const channel = await connection.openChannel(
        'apps.attach',
        { id, mode: 'stdin' },
        { onData() {}, onFrame() {}, onClose() {} },
      );
      try {
        channel.sendInput(Buffer.from(data, 'utf8'));
      } finally {
        channel.close();
      }
    },

    async gameRcon(gameId, command, target) {
      requireConnection();
      const result = await connection.request<{ output: string }>('game.rcon', {
        gameId,
        command,
        target,
      });
      return result.output;
    },

    fsList(scope, path) {
      requireConnection();
      return connection.request('fs.list', { scope, path });
    },
    tagImage(source, target) {
      requireConnection();
      return connection.request('images.tag', { source, target });
    },
    async imageDigest(image) {
      requireConnection();
      const result = await connection.request<{ digest: string | null }>('images.digest', {
        image,
      });
      return result.digest;
    },
    fsRead(scope, path) {
      requireConnection();
      // One reply must fit in one link message (1 MiB after JSON escaping);
      // a larger file comes back marked truncated rather than cutting the link.
      return connection.request('fs.read', { scope, path, maxBytes: REMOTE_READ_BYTES });
    },
    fsWrite(scope, path, content, createBackup) {
      requireConnection();
      return connection.request('fs.write', { scope, path, content, createBackup });
    },
    fsMkdir(scope, path) {
      requireConnection();
      return connection.request('fs.mkdir', { scope, path });
    },
    fsRename(scope, from, to) {
      requireConnection();
      return connection.request('fs.rename', { scope, path: from, to });
    },
    fsDelete(scope, path) {
      requireConnection();
      return connection.request('fs.delete', { scope, path });
    },
    fsZip(scope, path, to) {
      requireConnection();
      return connection.request('fs.zip', { scope, path, to });
    },
    fsUnzip(scope, path, to) {
      requireConnection();
      return connection.request('fs.unzip', { scope, path, to });
    },
    gameConfigRead(scope, path, format) {
      requireConnection();
      return connection.request('game.config.read', { scope, path, format });
    },
    gameConfigWrite(scope, path, format, values) {
      requireConnection();
      return connection.request('game.config.write', { scope, path, format, values });
    },
    backupCreate(gameId) {
      requireConnection();
      return connection.request('backup.create', { gameId });
    },
    async backupDelete(gameId, backupPath) {
      requireConnection();
      await connection.request('backup.delete', { gameId, backupPath });
    },
    async backupPrune(gameId, keep) {
      requireConnection();
      const result = await connection.request<{ removed: string[] }>('backup.prune', {
        gameId,
        keep,
      });
      return result.removed;
    },
    backupRestore(gameId, backupPath) {
      requireConnection();
      return connection.request('backup.restore', { gameId, backupPath });
    },
    async fsUpload(scope, path, body, size) {
      requireConnection();
      let failure: Error | null = null;
      let settle: { resolve: () => void; reject: (error: Error) => void } | null = null;
      const done = new Promise<void>((resolve, reject) => {
        settle = { resolve, reject };
      });
      const channel = await connection.openChannel(
        'fs.upload',
        { scope, path, size },
        {
          onFrame(frame) {
            if (frame.t === 'error') failure = new Error(frame.message);
          },
          onClose(code, reason) {
            if (code === 0) settle?.resolve();
            else settle?.reject(failure ?? new Error(reason));
          },
        },
      );
      try {
        for await (const chunk of body) channel.sendInput(Buffer.from(chunk));
        channel.end();
      } catch (error) {
        channel.close();
        throw error;
      }
      await done;
      return { ok: true };
    },
    async fsDownload(scope, path, handlers) {
      requireConnection();
      let ended = false;
      const finish = (error?: unknown): void => {
        if (ended) return;
        ended = true;
        if (error) handlers.onError(error);
        else handlers.onEnd();
      };
      const channel = await connection.openChannel(
        'fs.download',
        { scope, path },
        {
          onData(data) {
            handlers.onData(data);
          },
          onFrame(frame) {
            if (frame.t === 'error') finish(new Error(frame.message));
          },
          onClose(code, reason) {
            if (code === 0) finish();
            else finish(new Error(reason));
          },
        },
      );
      return {
        stop() {
          if (ended) return;
          ended = true;
          channel.close();
        },
      };
    },
  };
}

export function isAgentOffline(error: unknown): boolean {
  return error instanceof AgentOfflineError;
}

export function remoteErrorCode(error: unknown): number | null {
  if (error instanceof RpcRemoteError) return error.code;
  if (isAgentOffline(error)) return RPC_ERROR_CODES.UPSTREAM_FAILURE;
  return null;
}
