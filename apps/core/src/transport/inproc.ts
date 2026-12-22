import type { Collector } from '@hearth/agent/collect';
import type { DockerClient } from '@hearth/agent/docker';
import { listListeningPorts } from '@hearth/agent/net';
import type { AgentRuntime } from '@hearth/agent/runtime';
import { createChannelMux, RpcFailure } from '@hearth/agent/rpc';
import { decodeStreamFrame, encodeStreamFrame } from '@hearth/shared';

import type { AgentClient } from './types.js';

/**
 * The machine Hearth runs on. No socket, no loopback round-trip: the agent
 * module is called directly, which is what keeps the local host out of the
 * "localhost does not resolve in a container" class of bugs.
 *
 * The collector keeps the previous counter readings, so two collections must
 * never run at once: one at a time, in the order they were asked for.
 */
export function createInprocClient(
  collector: Collector,
  docker: DockerClient,
  runtime?: AgentRuntime,
): AgentClient {
  let queue: Promise<unknown> = Promise.resolve();

  function oneAtATime<T>(run: () => Promise<T>): Promise<T> {
    const next = queue.then(run, run);
    queue = next.catch(() => undefined);
    return next;
  }

  /** Run one runtime handler without a channel: file operations need none. */
  async function rpc<T>(method: string, params: unknown): Promise<T> {
    const handler = runtime?.handlers[method];
    if (!handler) throw new RpcFailure(-32601, `The local agent has no ${method}.`);
    const context = {
      requestId: 0,
      signal: new AbortController().signal,
      channels: {
        open: () => {
          throw new RpcFailure(-32000, 'This operation needs a stream.');
        },
      },
      notify: () => undefined,
    } as unknown as Parameters<typeof handler>[1];
    return (await handler(params, context)) as T;
  }

  return {
    hostInfo() {
      return oneAtATime(() => collector.metadata());
    },
    statsOnce() {
      return oneAtATime(() => collector.collect());
    },
    async ping() {
      return { ok: true };
    },
    dockerPing() {
      return docker.ping();
    },
    listApps() {
      return docker.list();
    },
    inspectApp(id) {
      return docker.inspect(id);
    },
    startApp(id) {
      return docker.start(id);
    },
    stopApp(id, timeoutSeconds) {
      return docker.stop(id, timeoutSeconds);
    },
    restartApp(id, timeoutSeconds) {
      return docker.restart(id, timeoutSeconds);
    },
    pauseApp(id) {
      return docker.pause(id);
    },
    unpauseApp(id) {
      return docker.unpause(id);
    },
    removeApp(id, force) {
      return docker.remove(id, force);
    },
    appLogs(id, options) {
      return docker.logs(id, options);
    },
    followAppLogs(id, options, handlers) {
      return docker.followLogs(id, options, handlers);
    },
    // Container stats have their own per-container counters, so they must not
    // queue behind (or block) the host metrics collector.
    appStats(id) {
      return docker.statsOnce(id);
    },
    openTerminalApp(id, mode, handlers) {
      return docker.openTerminal(id, mode, handlers);
    },
    async listeningPorts() {
      return listListeningPorts();
    },
    async sendConsoleInput(id, data) {
      const session = await docker.openTerminal(id, 'attach', {
        onData: () => undefined,
        onEnd: () => undefined,
        onError: () => undefined,
      });
      try {
        session.write(data);
      } finally {
        session.close();
      }
    },
    async gameRcon(_gameId, command, target) {
      const result = await rpc<{ output: string }>('game.rcon', { command, target });
      return result.output;
    },
    fsList(scope, path) {
      return rpc('fs.list', { scope, path });
    },
    tagImage(source, target) {
      return rpc('images.tag', { source, target });
    },
    async imageDigest(image) {
      const result = await rpc<{ digest: string | null }>('images.digest', { image });
      return result.digest;
    },
    fsRead(scope, path) {
      return rpc('fs.read', { scope, path });
    },
    fsWrite(scope, path, content, createBackup) {
      return rpc('fs.write', { scope, path, content, createBackup });
    },
    fsMkdir(scope, path) {
      return rpc('fs.mkdir', { scope, path });
    },
    fsRename(scope, from, to) {
      return rpc('fs.rename', { scope, path: from, to });
    },
    fsDelete(scope, path) {
      return rpc('fs.delete', { scope, path });
    },
    fsZip(scope, path, to) {
      return rpc('fs.zip', { scope, path, to });
    },
    fsUnzip(scope, path, to) {
      return rpc('fs.unzip', { scope, path, to });
    },
    gameConfigRead(scope, path, format) {
      return rpc('game.config.read', { scope, path, format });
    },
    gameConfigWrite(scope, path, format, values) {
      return rpc('game.config.write', { scope, path, format, values });
    },
    backupCreate(gameId) {
      return rpc('backup.create', { gameId });
    },
    async backupDelete(gameId, backupPath) {
      await rpc('backup.delete', { gameId, backupPath });
    },
    async backupPrune(gameId, keep) {
      const result = await rpc<{ removed: string[] }>('backup.prune', { gameId, keep });
      return result.removed;
    },
    backupRestore(gameId, backupPath) {
      return rpc('backup.restore', { gameId, backupPath });
    },
    async fsUpload(scope, path, body, size) {
      const handler = runtime?.handlers['fs.upload'];
      if (!handler) throw new RpcFailure(-32601, 'The local agent has no fs.upload.');
      let failure: Error | null = null;
      let settle: { resolve: () => void; reject: (error: Error) => void } | null = null;
      const done = new Promise<void>((resolve, reject) => {
        settle = { resolve, reject };
      });
      const mux = createChannelMux({
        sendBinary: () => undefined,
        sendText: (frame) => {
          if (frame.t === 'error') failure = new Error(frame.message);
          if (frame.t === 'exit') {
            if (frame.code === 0) settle?.resolve();
            else settle?.reject(failure ?? new Error('The upload did not finish.'));
          }
        },
      });
      const context = {
        requestId: 0,
        signal: new AbortController().signal,
        channels: mux,
        notify: () => undefined,
      } as unknown as Parameters<typeof handler>[1];
      const opened = (await handler({ scope, path, size }, context)) as { channel: number };
      try {
        for await (const chunk of body) {
          mux.handleBinary(encodeStreamFrame(opened.channel, Buffer.from(chunk)));
        }
        mux.handleControl({ t: 'end', channel: opened.channel });
      } catch (error) {
        mux.handleControl({ t: 'close', channel: opened.channel });
        throw error;
      }
      await done;
      return { ok: true };
    },
    async fsDownload(scope, path, handlers) {
      const handler = runtime?.handlers['fs.download'];
      if (!handler) throw new RpcFailure(-32601, 'The local agent has no fs.download.');
      const mux = createChannelMux({
        sendBinary: (frame) => {
          const decoded = decodeStreamFrame(frame);
          handlers.onData(Buffer.from(decoded.data));
        },
        sendText: (frame) => {
          if (frame.t === 'error') handlers.onError(new Error(frame.message));
          if (frame.t === 'exit') {
            if (frame.code === 0) handlers.onEnd();
            else handlers.onError(new Error(frame.reason));
          }
        },
      });
      const context = {
        requestId: 0,
        signal: new AbortController().signal,
        channels: mux,
        notify: () => undefined,
      } as unknown as Parameters<typeof handler>[1];
      const opened = (await handler({ scope, path }, context)) as { channel: number };
      let stopped = false;
      return {
        stop() {
          if (stopped) return;
          stopped = true;
          mux.handleControl({ t: 'close', channel: opened.channel });
        },
      };
    },
  };
}
