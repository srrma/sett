import type { Collector } from '@hearth/agent/collect';
import type { DockerClient, TerminalSession } from '@hearth/agent/docker';
import type { FileContent, HostInfo } from '@hearth/shared';
import { realpathSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';

import { ForbiddenPathError, resolveInScope } from './fs/guard.js';
import { createScopeRoot, type FsScope } from './fs/scope.js';
import {
  download,
  FileOperationError,
  listDir,
  mkdir,
  readFile,
  remove,
  rename,
  unzipArchive,
  upload,
  writeFile,
  zipDirectory,
} from './files-ops.js';
import {
  createBackup,
  deleteBackupFile,
  InsufficientDiskError,
  listBackupFiles,
  pruneBackups,
  restoreBackup,
} from './games/backup.js';
import {
  parseProperties,
  type PropertiesDocument,
  serializeProperties,
  updateProperties,
} from './games/config-document.js';
import { rconWithRetry, type RconTarget } from './games/rcon.js';
import { RPC_ERROR_CODES, RpcFailure, type RpcContext, type RpcHandler } from './rpc.js';
import { detectDockerVersions } from './versions.js';

function idParam(params: unknown): string {
  const value = (params as { id?: unknown } | null)?.id;
  if (typeof value !== 'string' || value.length === 0) {
    throw new RpcFailure(RPC_ERROR_CODES.INVALID_PARAMS, 'An app id is required.');
  }
  return value;
}

function numberParam(params: unknown, key: string, fallback: number): number {
  const value = (params as Record<string, unknown> | null)?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function scopeParam(params: unknown): FsScope {
  const scope = (params as { scope?: unknown } | null)?.scope;
  if (!scope || typeof scope !== 'object') {
    throw new RpcFailure(RPC_ERROR_CODES.INVALID_PARAMS, 'A scope is required.');
  }
  const record = scope as Record<string, unknown>;
  if (record.kind === 'game' && typeof record.gameId === 'string') {
    return { kind: 'game', gameId: record.gameId };
  }
  if (record.kind === 'stack' && typeof record.stackName === 'string') {
    return {
      kind: 'stack',
      stackName: record.stackName,
      sub: typeof record.sub === 'string' ? record.sub : '.',
    };
  }
  throw new RpcFailure(RPC_ERROR_CODES.INVALID_PARAMS, 'That scope is not supported.');
}

function stringParam(params: unknown, key: string): string {
  const value = (params as Record<string, unknown> | null)?.[key];
  if (typeof value !== 'string') {
    throw new RpcFailure(RPC_ERROR_CODES.INVALID_PARAMS, `${key} is required.`);
  }
  return value;
}

export type AgentRuntimeOptions = {
  collector: Collector;
  docker: DockerClient;
  listeningPorts: () => Promise<{ port: number; proto: 'tcp' | 'udp' }[]>;
  /** Where stacks (and each game's data folder) live on this machine. */
  stacksDir: string;
  /** Where backups and agent state are written. */
  dataDir: string;
  /** Which stack holds a game's data folder. */
  stackForGame: (gameId: string) => { name: string } | null;
};

export type AgentRuntime = {
  handlers: Record<string, RpcHandler>;
  longRunning: string[];
  metadata(): Promise<HostInfo>;
  dispose(): void;
};

/**
 * The methods a remote agent answers. One runtime lives per socket, so timers
 * and streams stop when that connection ends.
 */
export function createAgentRuntime(options: AgentRuntimeOptions): AgentRuntime {
  const { collector, docker } = options;
  const timers = new Set<NodeJS.Timeout>();
  const followers = new Set<{ stop(): void }>();
  let info: HostInfo | null = null;

  const scopeRoot = createScopeRoot({
    stacksDir: options.stacksDir,
    stackForGame: options.stackForGame,
  });

  function fileScope(params: unknown): { root: string; rel: string } {
    const root = scopeRoot(scopeParam(params));
    const rel = (params as { path?: unknown } | null)?.path;
    if (rel !== undefined && typeof rel !== 'string') {
      throw new RpcFailure(RPC_ERROR_CODES.INVALID_PARAMS, 'path must be text.');
    }
    return { root, rel: rel ?? '' };
  }

  async function metadata(): Promise<HostInfo> {
    if (info) return info;
    const base = await collector.metadata();
    const versions = await detectDockerVersions();
    info = {
      os: base.os,
      kernel: base.kernel,
      arch: base.arch,
      cpuModel: base.cpuModel,
      cores: base.cores,
      memTotal: base.memTotal,
      dockerVersion: base.dockerVersion || versions.dockerVersion,
      composeVersion: base.composeVersion || versions.composeVersion,
      hostname: base.hostname,
    };
    return info;
  }

  /**
   * A repeating push. When the request that asked for it is cancelled or
   * times out, the pushes stop with it; otherwise a hub that walks away leaves
   * a collector running for good.
   */
  function addInterval(ms: number, context: RpcContext, run: () => Promise<void> | void): void {
    const timer = setInterval(() => void run(), Math.max(250, ms));
    timer.unref?.();
    timers.add(timer);
    context.signal.addEventListener(
      'abort',
      () => {
        clearInterval(timer);
        timers.delete(timer);
      },
      { once: true },
    );
  }

  /**
   * A file problem as a JSON-RPC failure: the person gets a sentence, and the
   * system's own words (with host paths) stay in the log.
   */
  function fileFailure(error: unknown): RpcFailure {
    if (error instanceof RpcFailure) return error;
    if (error instanceof FileOperationError) return new RpcFailure(error.rpcCode, error.message);
    if (error instanceof ForbiddenPathError) {
      return new RpcFailure(RPC_ERROR_CODES.FORBIDDEN, error.message);
    }
    const table: Record<string, [number, string]> = {
      ENOENT: [RPC_ERROR_CODES.NOT_FOUND, 'Nothing is there with that name.'],
      EEXIST: [RPC_ERROR_CODES.CONFLICT, 'Something is already there with that name.'],
      EACCES: [
        RPC_ERROR_CODES.UPSTREAM_FAILURE,
        'Hearth is not allowed to change that. Check who owns it.',
      ],
      EPERM: [
        RPC_ERROR_CODES.UPSTREAM_FAILURE,
        'Hearth is not allowed to change that. Check who owns it.',
      ],
      EISDIR: [RPC_ERROR_CODES.UPSTREAM_FAILURE, 'That is a folder, not a file.'],
      ENOTDIR: [RPC_ERROR_CODES.UPSTREAM_FAILURE, 'That is a file, not a folder.'],
      ENOTEMPTY: [RPC_ERROR_CODES.CONFLICT, 'That folder is not empty.'],
      ENOSPC: [RPC_ERROR_CODES.UPSTREAM_FAILURE, 'The disk is full.'],
      EBUSY: [
        RPC_ERROR_CODES.UPSTREAM_FAILURE,
        'That file is busy right now. Try again in a moment.',
      ],
      ETXTBSY: [
        RPC_ERROR_CODES.UPSTREAM_FAILURE,
        'That file is busy right now. Try again in a moment.',
      ],
      ENAMETOOLONG: [RPC_ERROR_CODES.INVALID_PARAMS, 'That name is too long.'],
    };
    const entry = table[(error as { code?: unknown } | null)?.code as string];
    if (entry) return new RpcFailure(entry[0], entry[1]);
    return new RpcFailure(
      RPC_ERROR_CODES.UPSTREAM_FAILURE,
      'The file could not be changed. Try again; if it keeps happening, check the log.',
      error instanceof Error ? error.message : undefined,
    );
  }

  async function fileOp<T>(run: () => T | Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      throw fileFailure(error);
    }
  }

  /** A settings file must be text, and small enough to be read whole. */
  function settingsFile(params: unknown): FileContent {
    const { root, rel } = fileScope(params);
    const file = readFile({ root }, rel);
    if (file.binary) {
      throw new RpcFailure(
        RPC_ERROR_CODES.INVALID_PARAMS,
        'That file is not a text file, so its settings cannot be edited here.',
      );
    }
    if (file.truncated) {
      throw new RpcFailure(
        RPC_ERROR_CODES.UPSTREAM_FAILURE,
        'That file is too large to edit as settings.',
      );
    }
    return file;
  }

  async function openTerminal(
    id: string,
    mode: 'exec' | 'attach',
    context: RpcContext,
  ): Promise<{ channel: number }> {
    let session: TerminalSession | null = null;
    let closed = false;
    const close = (): void => {
      if (closed) return;
      closed = true;
      session?.close();
      session = null;
    };
    const channel = context.channels.open({
      onInput(data) {
        if (!closed && session) session.write(data.toString('utf8'));
      },
      onResize(cols, rows) {
        if (!closed && session) void session.resize(cols, rows).catch(() => undefined);
      },
      onClose: close,
    });
    context.signal.addEventListener('abort', () => channel.close(0, 'cancelled'), { once: true });
    channel.sendReady('stdin', true);
    try {
      const opened = await docker.openTerminal(id, mode, {
        onData(_stream, data) {
          channel.sendData(data);
        },
        onEnd(code, reason) {
          channel.close(code, reason);
          close();
        },
        onError() {
          channel.sendError('TERMINAL_UNAVAILABLE', 'The terminal stopped answering.');
          channel.close(1011, 'upstream');
          close();
        },
      });
      session = opened;
      if (closed) session.close();
      return { channel: channel.id };
    } catch (error) {
      // The channel was opened before Docker answered; without this a failed
      // open leaves it counting against the hub's open channels.
      channel.close(1011, 'terminal unavailable');
      close();
      throw new RpcFailure(RPC_ERROR_CODES.UPSTREAM_FAILURE, message(error));
    }
  }

  const handlers: Record<string, RpcHandler> = {
    async 'host.info'() {
      return metadata();
    },
    async 'host.statsOnce'() {
      return collector.collect();
    },
    async 'host.stats'(params, context) {
      const intervalMs = numberParam(params, 'intervalMs', 10_000);
      addInterval(intervalMs, context, async () => {
        try {
          const sample = await collector.collect();
          context.notify('host.stats', { sample });
        } catch {
          // The next tick tries again; the hub notices the missing samples.
        }
      });
      return { ok: true };
    },
    async 'docker.ping'() {
      return docker.ping();
    },
    async 'apps.list'() {
      return docker.list();
    },
    async 'apps.inspect'(params) {
      return docker.inspect(idParam(params));
    },
    async 'apps.start'(params) {
      await docker.start(idParam(params));
      return { state: 'running' };
    },
    async 'apps.stop'(params) {
      await docker.stop(idParam(params), numberParam(params, 'timeoutSeconds', 10));
      return { state: 'exited' };
    },
    async 'apps.restart'(params) {
      await docker.restart(idParam(params), numberParam(params, 'timeoutSeconds', 10));
      return { state: 'running' };
    },
    async 'apps.pause'(params) {
      await docker.pause(idParam(params));
      return { state: 'paused' };
    },
    async 'apps.unpause'(params) {
      await docker.unpause(idParam(params));
      return { state: 'running' };
    },
    async 'apps.remove'(params) {
      await docker.remove(idParam(params), (params as { force?: unknown } | null)?.force === true);
      return { ok: true };
    },
    async 'apps.update'() {
      throw new RpcFailure(
        RPC_ERROR_CODES.UPSTREAM_FAILURE,
        'Updating an app is not available from this agent yet.',
      );
    },
    async 'apps.stats'(params, context) {
      const id = idParam(params);
      if ((params as { once?: unknown } | null)?.once === true) {
        return docker.statsOnce(id);
      }
      const intervalMs = numberParam(params, 'intervalMs', 2000);
      addInterval(intervalMs, context, async () => {
        try {
          context.notify('apps.stats', { id, stat: await docker.statsOnce(id) });
        } catch {
          // Container may have exited; ignore until cancelled or closed.
        }
      });
      return { ok: true };
    },
    async 'apps.logs'(params, context) {
      const id = idParam(params);
      const tail = numberParam(params, 'tail', 200);
      const follow = (params as { follow?: unknown } | null)?.follow !== false;
      let follower: { stop(): void } | null = null;
      const stopFollower = (): void => {
        if (!follower) return;
        followers.delete(follower);
        follower.stop();
        follower = null;
      };
      const channel = context.channels.open({ onClose: stopFollower });
      channel.sendReady('log', false);
      context.signal.addEventListener('abort', () => channel.close(0, 'cancelled'), { once: true });
      // Send frames only after the response carrying the channel id is written.
      queueMicrotask(() => {
        if (!follow) {
          void docker
            .logs(id, { tail })
            .then((lines) => {
              for (const line of lines) channel.sendLine(line.stream, line.text);
              channel.close(0, 'log-ended');
            })
            .catch((error: unknown) => {
              channel.sendError('DOCKER_UNREACHABLE', message(error));
              channel.close(1011, 'upstream');
            });
          return;
        }
        void docker
          .followLogs(
            id,
            { tail },
            {
              onLine(line) {
                channel.sendLine(line.stream, line.text);
              },
              onEnd() {
                stopFollower();
                channel.close(0, 'log-ended');
              },
              onError(error) {
                stopFollower();
                channel.sendError('DOCKER_UNREACHABLE', message(error));
                channel.close(1011, 'upstream');
              },
            },
          )
          .then((opened) => {
            if (!channel.isOpen()) {
              opened.stop();
              return;
            }
            follower = opened;
            followers.add(opened);
          })
          .catch((error: unknown) => {
            channel.sendError('DOCKER_UNREACHABLE', message(error));
            channel.close(1011, 'upstream');
          });
      });
      return { channel: channel.id };
    },
    async 'apps.attach'(params, context) {
      return openTerminal(idParam(params), 'attach', context);
    },
    async 'apps.exec'(params, context) {
      return openTerminal(idParam(params), 'exec', context);
    },
    async 'fs.list'(params) {
      return fileOp(() => {
        const { root, rel } = fileScope(params);
        return { path: rel, entries: listDir({ root }, rel) };
      });
    },
    async 'fs.read'(params) {
      return fileOp(() => {
        const { root, rel } = fileScope(params);
        const maxBytes = numberParam(params, 'maxBytes', 2 * 1024 * 1024);
        return readFile({ root }, rel, maxBytes);
      });
    },
    async 'fs.write'(params) {
      return fileOp(() => {
        const { root, rel } = fileScope(params);
        const content = stringParam(params, 'content');
        const createBackup = (params as { createBackup?: unknown } | null)?.createBackup === true;
        return writeFile({ root }, rel, content, { createBackup });
      });
    },
    async 'fs.mkdir'(params) {
      return fileOp(() => {
        const { root, rel } = fileScope(params);
        mkdir({ root }, rel);
        return { ok: true };
      });
    },
    async 'fs.rename'(params) {
      return fileOp(() => {
        const { root, rel } = fileScope(params);
        rename({ root }, rel, stringParam(params, 'to'));
        return { ok: true };
      });
    },
    async 'fs.delete'(params) {
      return fileOp(() => {
        const { root, rel } = fileScope(params);
        remove({ root }, rel);
        return { ok: true };
      });
    },
    async 'fs.stat'(params) {
      return fileOp(() => {
        const { root, rel } = fileScope(params);
        const target = resolveInScope(root, rel);
        const stat = statSync(target);
        return {
          type: stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : 'other',
          size: stat.size,
          mtime: Math.max(0, Math.floor(stat.mtimeMs)),
          mode: stat.mode,
        };
      });
    },
    async 'fs.zip'(params) {
      return fileOp(async () => {
        const { root, rel } = fileScope(params);
        await zipDirectory({ root }, rel, stringParam(params, 'to'));
        return { ok: true };
      });
    },
    async 'fs.unzip'(params) {
      return fileOp(async () => {
        const { root, rel } = fileScope(params);
        await unzipArchive({ root }, rel, stringParam(params, 'to'));
        return { ok: true };
      });
    },
    async 'fs.download'(params, context) {
      const { root, rel } = fileScope(params);
      const { stream, size } = download({ root }, rel);
      const channel = context.channels.open({
        onClose() {
          (stream as unknown as { destroy?(): void }).destroy?.();
        },
      });
      channel.sendReady('log', false);
      context.signal.addEventListener('abort', () => channel.close(0, 'cancelled'), { once: true });
      queueMicrotask(() => {
        stream.on('data', (chunk: Buffer) => channel.sendData(chunk));
        stream.on('end', () => channel.close(0, 'download-ended'));
        stream.on('error', (error: Error) => {
          channel.sendError('DOWNLOAD_FAILED', error.message);
          channel.close(1011, 'upstream');
        });
      });
      return { channel: channel.id, size };
    },
    async 'fs.upload'(params, context) {
      const { root, rel } = fileScope(params);
      const { PassThrough } = await import('node:stream');
      const sink = new PassThrough();
      const expected = numberParam(params, 'size', -1);
      let received = 0;
      let closed = false;
      const channel = context.channels.open({
        onInput(data) {
          if (closed) return;
          received += data.length;
          sink.write(data);
        },
        onEnd() {
          if (closed) return;
          closed = true;
          // A short file is an interrupted upload, not a smaller one: the
          // temporary file is thrown away and the old file stays.
          if (expected >= 0 && received !== expected) {
            sink.destroy(new Error('The upload stopped before the whole file arrived.'));
            return;
          }
          sink.end();
        },
        onClose() {
          if (closed) return;
          closed = true;
          // Aborted by the hub: never rename a partial file over the old one.
          sink.destroy();
        },
      });
      context.signal.addEventListener('abort', () => channel.close(0, 'cancelled'), { once: true });
      channel.sendReady('stdin', false);
      const done = upload({ root }, rel, sink, numberParam(params, 'maxBytes', 1024 * 1024 * 1024));
      queueMicrotask(() => {
        void done
          .then((result) => {
            closed = true;
            channel.sendInfo(`uploaded ${result.bytes} bytes`);
            channel.close(0, 'upload-ended');
          })
          .catch((error: unknown) => {
            closed = true;
            channel.sendError('UPLOAD_FAILED', message(error));
            channel.close(1011, 'upstream');
          });
      });
      return { channel: channel.id };
    },
    async 'images.digest'(params) {
      return { digest: await options.docker.imageDigest(stringParam(params, 'image')) };
    },
    async 'images.tag'(params) {
      await options.docker.tagImage(stringParam(params, 'source'), stringParam(params, 'target'));
      return { ok: true };
    },
    async 'game.rcon'(params) {
      const command = stringParam(params, 'command');
      const target = (params as { target?: unknown } | null)?.target;
      if (!target || typeof target !== 'object') {
        throw new RpcFailure(RPC_ERROR_CODES.INVALID_PARAMS, 'A console target is required.');
      }
      const output = await rconWithRetry(target as RconTarget, command);
      return { output };
    },
    async 'game.config.read'(params) {
      return fileOp(() => {
        const file = settingsFile(params);
        const format = ((params as { format?: unknown } | null)?.format ?? 'properties') as string;
        if (format !== 'properties') return { raw: file.content, document: null, truncated: false };
        return { raw: file.content, document: parseProperties(file.content), truncated: false };
      });
    },
    async 'game.config.write'(params) {
      return fileOp(() => {
        const { root, rel } = fileScope(params);
        const format = ((params as { format?: unknown } | null)?.format ?? 'properties') as string;
        const values = (params as { values?: unknown } | null)?.values;
        const entries = values && typeof values === 'object' ? Object.entries(values) : null;
        if (
          format !== 'properties' ||
          !entries ||
          entries.some(([key, value]) => key === '' || typeof value !== 'string')
        ) {
          throw new RpcFailure(
            RPC_ERROR_CODES.INVALID_PARAMS,
            'Only properties files can be updated, one text value per setting.',
          );
        }
        const current = settingsFile(params);
        const document = parseProperties(current.content);
        let next: PropertiesDocument;
        try {
          next = updateProperties(document, Object.fromEntries(entries) as Record<string, string>);
        } catch (error) {
          throw new RpcFailure(
            RPC_ERROR_CODES.INVALID_PARAMS,
            error instanceof Error ? error.message : 'Those settings could not be saved.',
          );
        }
        writeFile({ root }, rel, serializeProperties(next), { createBackup: true });
        return { ok: true };
      });
    },
    async 'backup.create'(params) {
      const gameId = stringParam(params, 'gameId');
      const sourceDir = scopeRoot({ kind: 'game', gameId });
      try {
        return await createBackup({ dataDir: options.dataDir, gameId, sourceDir });
      } catch (error) {
        if (error instanceof InsufficientDiskError) {
          throw new RpcFailure(RPC_ERROR_CODES.INSUFFICIENT_DISK, error.message);
        }
        throw error;
      }
    },
    async 'backup.list'(params) {
      const gameId = stringParam(params, 'gameId');
      return { backups: listBackupFiles(options.dataDir, gameId) };
    },
    async 'backup.prune'(params) {
      const gameId = stringParam(params, 'gameId');
      const keep = numberParam(params, 'keep', 3);
      return { removed: pruneBackups(options.dataDir, gameId, keep) };
    },
    async 'backup.delete'(params) {
      const gameId = stringParam(params, 'gameId');
      const backupPath = stringParam(params, 'backupPath');
      deleteBackupFile(options.dataDir, gameId, backupPath);
      return { ok: true };
    },
    async 'backup.restore'(params) {
      const archivePath = stringParam(params, 'backupPath');
      const gameId = stringParam(params, 'gameId');
      const target = scopeRoot({ kind: 'game', gameId });
      const allowed = join(realpathSync(options.dataDir), 'backups', gameId);
      let real: string;
      try {
        real = realpathSync(archivePath);
      } catch {
        throw new RpcFailure(RPC_ERROR_CODES.NOT_FOUND, 'That backup file is not there.');
      }
      if (real !== allowed && !real.startsWith(`${allowed}${sep}`)) {
        throw new RpcFailure(
          RPC_ERROR_CODES.FORBIDDEN,
          'That file is not one of this game’s backups.',
        );
      }
      return restoreBackup({ archivePath: real, targetDir: target });
    },
    async 'net.ports'() {
      const used = await options.listeningPorts();
      return { used: used.map((entry) => ({ ...entry, appId: null })), free: [] };
    },
  };

  return {
    handlers,
    longRunning: [
      'apps.logs',
      'apps.attach',
      'apps.exec',
      'host.stats',
      'apps.stats',
      'fs.upload',
      'fs.download',
    ],
    metadata,
    dispose() {
      for (const timer of timers) clearInterval(timer);
      timers.clear();
      for (const follower of [...followers]) follower.stop();
      followers.clear();
    },
  };
}
