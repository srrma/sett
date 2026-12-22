import { totalmem } from 'node:os';

import Docker from 'dockerode';

import type { AppLogLine } from '@hearth/shared';

import {
  openTerminalSession,
  type TerminalHandlers,
  type TerminalMode,
  type TerminalSession,
} from './attach.js';
import { createLogDecoder, demuxDockerLog } from './demux.js';
import {
  mapDetail,
  mapStats,
  mapSummary,
  type ContainerDetail,
  type ContainerStat,
  type ContainerSummary,
  type RawContainer,
  type RawStats,
} from './map.js';

export type DockerOptions = {
  socketPath?: string;
  host?: string;
  port?: number;
  /** A wedged daemon must fail a call instead of holding a route or a lock. */
  requestTimeoutMs?: number;
};

export type LogOptions = { tail?: number };

export type FollowHandlers = {
  onLine(line: AppLogLine): void;
  onEnd(): void;
  onError(error: unknown): void;
};

export type LogFollower = { stop(): void };

export interface DockerClient {
  ping(): Promise<{ ok: boolean; error?: string }>;
  list(): Promise<ContainerSummary[]>;
  inspect(id: string): Promise<ContainerDetail>;
  start(id: string): Promise<void>;
  stop(id: string, timeoutSeconds: number): Promise<void>;
  restart(id: string, timeoutSeconds: number): Promise<void>;
  pause(id: string): Promise<void>;
  unpause(id: string): Promise<void>;
  remove(id: string, force: boolean): Promise<void>;
  logs(id: string, options?: LogOptions): Promise<AppLogLine[]>;
  followLogs(id: string, options: LogOptions, handlers: FollowHandlers): Promise<LogFollower>;
  statsOnce(id: string): Promise<ContainerStat>;
  /** Point a tag at an image already on this machine (rollback). */
  tagImage(source: string, target: string): Promise<void>;
  /** The digest a local image was pulled as, or null when it has none. */
  imageDigest(image: string): Promise<string | null>;
  openTerminal(
    id: string,
    mode: TerminalMode,
    handlers: TerminalHandlers,
  ): Promise<TerminalSession>;
}

type Totals = { ts: number; rx: number; tx: number; read: number; write: number };

/**
 * The Docker socket is root-equivalent. This wrapper is deliberately narrow:
 * only the operations the app page needs, no raw API escape hatch.
 */
export function createDockerClient(options: DockerOptions = {}): DockerClient {
  const docker = new Docker(
    options.host
      ? { host: options.host, port: options.port }
      : { socketPath: options.socketPath ?? '/var/run/docker.sock' },
  );

  // Rates need two readings. The first one after boot reports zero rather than
  // a made-up number, which is the honest answer for "no interval has passed".
  const totals = new Map<string, Totals>();
  const timeoutMs = options.requestTimeoutMs ?? 15_000;

  return {
    async ping() {
      try {
        await within(docker.ping(), 5_000);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: messageOf(error) };
      }
    },

    async list() {
      const raw = (await within(
        docker.listContainers({ all: true }),
        timeoutMs,
      )) as unknown as RawContainer[];
      return raw.map(mapSummary);
    },

    async inspect(id) {
      const raw = (await within(
        docker.getContainer(id).inspect(),
        timeoutMs,
      )) as unknown as RawContainer;
      return mapDetail(raw);
    },

    start(id) {
      return within(docker.getContainer(id).start(), timeoutMs);
    },

    stop(id, timeoutSeconds) {
      return within(
        docker.getContainer(id).stop({ t: timeoutSeconds }),
        Math.max(timeoutMs, (timeoutSeconds + 5) * 1000),
      );
    },

    restart(id, timeoutSeconds) {
      return within(
        docker.getContainer(id).restart({ t: timeoutSeconds }),
        Math.max(timeoutMs, (timeoutSeconds + 5) * 1000),
      );
    },

    pause(id) {
      return within(docker.getContainer(id).pause(), timeoutMs);
    },

    unpause(id) {
      return within(docker.getContainer(id).unpause(), timeoutMs);
    },

    async remove(id, force) {
      // Never `v`: volumes are the user's data.
      await within(docker.getContainer(id).remove({ force }), timeoutMs);
      totals.delete(id);
    },

    async logs(id, logOptions = {}) {
      const container = docker.getContainer(id);
      const info = (await within(container.inspect(), timeoutMs)) as unknown as RawContainer;
      const raw = await within(
        container.logs({
          stdout: true,
          stderr: true,
          timestamps: false,
          tail: clampTail(logOptions.tail),
        }),
        timeoutMs,
      );
      return demuxDockerLog(raw, info.Config?.Tty === true);
    },

    async followLogs(id, logOptions, handlers) {
      const container = docker.getContainer(id);
      const info = (await within(container.inspect(), timeoutMs)) as unknown as RawContainer;
      // dockerode hands back the stream before the daemon writes anything, so
      // no timeout applies here: an idle app may be silent for hours. The
      // caller closes the follower when its socket goes away.
      const stream = await container.logs({
        follow: true,
        stdout: true,
        stderr: true,
        timestamps: false,
        tail: clampTail(logOptions.tail),
      });

      let done = false;
      const decoder = createLogDecoder(info.Config?.Tty === true, handlers.onLine);
      const finish = (error?: unknown): void => {
        if (done) return;
        done = true;
        decoder.end();
        if (error) handlers.onError(error);
        else handlers.onEnd();
      };

      stream.on('data', (chunk: Buffer | string) => {
        decoder.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      });
      stream.on('end', () => finish());
      stream.on('error', (error: unknown) => finish(error));

      return {
        stop() {
          done = true;
          (stream as unknown as { destroy?: () => void }).destroy?.();
        },
      };
    },

    openTerminal(id, mode, handlers) {
      return openTerminalSession(
        docker.getContainer(id) as unknown as Parameters<typeof openTerminalSession>[0],
        mode,
        handlers,
      );
    },

    async statsOnce(id) {
      const now = Date.now();
      // A container removed outside Hearth never calls remove(), so drop
      // counters nobody has read for an hour.
      for (const [key, value] of totals) {
        if (now - value.ts > 60 * 60 * 1000) totals.delete(key);
      }
      const raw = (await within(
        docker.getContainer(id).stats({ stream: false }),
        timeoutMs,
      )) as unknown as RawStats;
      const stat = mapStats(raw, now, totalmem());
      const previous = totals.get(id);
      totals.set(id, {
        ts: now,
        rx: stat.rxTotal,
        tx: stat.txTotal,
        read: stat.readTotal,
        write: stat.writeTotal,
      });

      // Docker reports counters, not rates. A restart resets them, so a
      // negative delta is treated as no traffic rather than a huge spike.
      const seconds = previous ? (now - previous.ts) / 1000 : 0;
      const rate = (current: number, before: number): number => {
        if (!previous || seconds < 0.5) return 0;
        return Math.max(0, Math.round((current - before) / seconds));
      };

      return {
        ts: stat.ts,
        cpuPct: stat.cpuPct,
        memUsed: stat.memUsed,
        memLimit: stat.memLimit,
        netRxBps: rate(stat.rxTotal, previous?.rx ?? 0),
        netTxBps: rate(stat.txTotal, previous?.tx ?? 0),
        blkReadBps: rate(stat.readTotal, previous?.read ?? 0),
        blkWriteBps: rate(stat.writeTotal, previous?.write ?? 0),
        rxTotal: stat.rxTotal,
        txTotal: stat.txTotal,
        readTotal: stat.readTotal,
        writeTotal: stat.writeTotal,
      };
    },
    async imageDigest(image) {
      try {
        const info = (await within(docker.getImage(image).inspect(), timeoutMs)) as {
          RepoDigests?: string[];
        };
        return info.RepoDigests?.[0] ?? null;
      } catch {
        return null;
      }
    },
    async tagImage(source, target) {
      const [name] = target.split('@');
      if (!name) throw new Error('That image name is not usable.');
      const slash = name.lastIndexOf('/');
      const colon = name.lastIndexOf(':');
      const repo = colon > slash ? name.slice(0, colon) : name;
      const tag = colon > slash ? name.slice(colon + 1) : 'latest';
      await docker.getImage(source).tag({ repo, tag });
    },
  };
}

export function clampTail(tail: number | undefined): number {
  if (tail === undefined || !Number.isFinite(tail)) return 200;
  return Math.min(5000, Math.max(1, Math.trunc(tail)));
}

/** The Docker socket is root; a request that never settles would hold a lock. */
function within<T>(run: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const error = new Error('Docker did not answer in time.') as Error & { code: string };
      error.code = 'DOCKER_TIMEOUT';
      reject(error);
    }, ms);
    timer.unref?.();
    run.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
