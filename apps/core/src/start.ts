import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createCollector } from '@hearth/agent/collect';
import { createComposeRunner, createDockerClient } from '@hearth/agent/docker';
import { listListeningPorts } from '@hearth/agent/net';
import { createAgentRuntime } from '@hearth/agent/runtime';
import { loadTemplates } from '@hearth/game-templates';
import { VERSION } from '@hearth/shared';
import type { FastifyInstance } from 'fastify';

import { loadConfig, parseDuration, parseListen, type Config } from './config.js';
import { openDatabase } from './db/index.js';
import { buildServer } from './http/server.js';
import { createLoginLimiter } from './security/rate-limit.js';
import { loadOrCreateSecretKey } from './security/secrets.js';
import { loadOrCreateHubKey } from './security/agent-keys.js';
import { createAppService } from './services/app-service.js';
import { createEventBus } from './services/event-bus.js';
import { createGameService } from './services/game-service.js';
import { createAlertService } from './services/alert-service.js';
import { createMonitorService } from './services/monitor-service.js';
import { createNotificationService } from './services/notification-service.js';
import { createUpdateService } from './services/update-service.js';
import { LOCAL_HOST_ID, ensureLocalHost } from './services/host-service.js';
import { createJobService } from './services/job-service.js';
import { createMetricsService } from './services/metrics-service.js';
import { createStackService } from './services/stack-service.js';
import { startOfflineMonitor } from './services/offline-monitor.js';
import { runRetention, vacuumIfDue } from './services/retention-service.js';
import { startSampler } from './services/sampler.js';
import { getSettingNumber, setSetting } from './services/settings-service.js';
import { createHostRegistry } from './transport/registry.js';
import { createInprocClient } from './transport/inproc.js';
import { createAgentHub } from './ws/agent.js';

export const RETENTION_INTERVAL_MS = 60_000;
const LAST_VACUUM_KEY = 'last_vacuum_at';

export type StartedServer = {
  app: FastifyInstance;
  config: Config;
  url: string;
  close(): Promise<void>;
};

export type StartOptions = {
  config?: Config;
  logger?: boolean | Record<string, unknown>;
  webRoot?: string | null;
  /** Tests stop the timers; the real server leaves them running. */
  timers?: boolean;
};

/** Where the built dashboard lives, whether we run from dist or from source. */
export function defaultWebRoot(): string | null {
  return fileURLToPath(new URL('../../web/dist', import.meta.url));
}

/** The log a running Hearth keeps. Secrets never reach it. */
function defaultLogger(): Record<string, unknown> {
  return {
    level: 'info',
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-hearth-token"]',
        '*.password',
        '*.token',
        '*.secret',
      ],
      censor: '[redacted]',
    },
  };
}

export async function startServer(options: StartOptions = {}): Promise<StartedServer> {
  const config = options.config ?? loadConfig();
  mkdirSync(config.dataDir, { recursive: true, mode: 0o750 });

  const { sqlite, db } = openDatabase(join(config.dataDir, 'hearth.db'));
  const secretKey = loadOrCreateSecretKey(config.dataDir);
  const hubKey = loadOrCreateHubKey(config.dataDir);

  // The in-process agent reads the host's procfs when it is mounted elsewhere.
  if (config.hostProc) process.env.HEARTH_HOST_PROC = config.hostProc;
  if (config.hostSys) process.env.HEARTH_HOST_SYS = config.hostSys;

  const collector = createCollector();
  const docker = createDockerClient({ socketPath: config.dockerSocket });
  const metrics = createMetricsService(db);
  const events = createEventBus();
  const jobs = createJobService({ events });
  const templates = loadTemplates();

  // The runtime needs to know which stack holds a game, and the game service
  // needs the agent the runtime backs. Fill the lookup in after both exist.
  let stackForGame: (gameId: string) => { name: string } | null = () => null;
  const runtime = createAgentRuntime({
    collector,
    docker,
    listeningPorts: async () => listListeningPorts(),
    stacksDir: config.stacksDir,
    dataDir: config.dataDir,
    stackForGame: (gameId) => stackForGame(gameId),
  });
  const agent = createInprocClient(collector, docker, runtime);
  const apps = createAppService({
    db,
    agent,
    hostId: LOCAL_HOST_ID,
    stacksDir: config.stacksDir,
    events,
  });
  const stacks = createStackService({
    db,
    agent,
    hostId: LOCAL_HOST_ID,
    stacksDir: config.stacksDir,
    compose: createComposeRunner(),
    jobs,
    onChanged: () => apps.sync(),
  });
  const games = createGameService({
    db,
    secretKey,
    templates,
    stacks,
    stacksDir: config.stacksDir,
    agent,
    hostId: LOCAL_HOST_ID,
    events,
  });
  stackForGame = (gameId) => {
    const stack = games.stackForGame(gameId);
    return stack ? { name: stack.name } : null;
  };
  const notifications = createNotificationService({ db, secretKey });
  const monitors = createMonitorService({ db, hostId: LOCAL_HOST_ID, agent, notifications });
  const alerts = createAlertService({ db, notifications });
  const updates = createUpdateService({ db, agent });
  const limiter = createLoginLimiter();

  await ensureLocalHost(db, await collector.metadata().catch(() => null));

  const registry = createHostRegistry({
    db,
    metrics,
    events,
    jobs,
    stacksDir: config.stacksDir,
  });
  registry.registerLocal({
    hostId: LOCAL_HOST_ID,
    client: agent,
    apps,
    stacks,
    games,
  });
  const agentHub = createAgentHub({ db, events, registry, hubKey });

  const app = await buildServer(
    {
      config,
      db,
      secretKey,
      metrics,
      apps,
      stacks,
      games,
      ops: { monitors, alerts, notifications, updates },
      jobs,
      events,
      agent,
      registry,
      hubKey,
      agentHub,
      limiter,
      version: VERSION,
      webRoot:
        options.webRoot === undefined ? (config.webRoot ?? defaultWebRoot()) : options.webRoot,
    },
    // Tests pass false; a real start logs, so a failure leaves a trail.
    { logger: options.logger === undefined ? defaultLogger() : options.logger },
  );

  const sampler = startSampler({
    client: agent,
    db,
    metrics,
    hostId: LOCAL_HOST_ID,
    events,
    onError: (error) => app.log.warn({ err: error }, 'metric sample failed'),
    onSample: (sample) => events.publish({ type: 'host.metrics', hostId: LOCAL_HOST_ID, sample }),
  });
  await stacks.list().catch((error) => app.log.warn({ err: error }, 'stack scan failed'));
  await sampler.collectNow();

  // The app list is a cache of what Docker reports; refresh it at boot and
  // once a minute. A Docker that is not there yet is not a fatal error.
  const appSync = apps.startSync(60_000, (error) =>
    app.log.warn({ err: error }, 'app list refresh failed'),
  );

  const offlineMonitor = startOfflineMonitor({ db, events, registry });

  // Daily backups run on their own timer; tests pass timers: false.
  const backupSchedule = options.timers === false ? null : games.startBackupSchedule();
  const playerRefresh = options.timers === false ? null : games.startPlayerRefresh();
  const monitorTimer = options.timers === false ? null : monitors.start();
  const alertTimer = options.timers === false ? null : alerts.start();
  const updateTimer = options.timers === false ? null : updates.start();

  let retentionTimer: NodeJS.Timeout | undefined;
  if (options.timers !== false) {
    if (getSettingNumber(db, LAST_VACUUM_KEY) === null) {
      setSetting(db, LAST_VACUUM_KEY, String(Date.now()));
    }

    retentionTimer = setInterval(() => {
      void (async () => {
        try {
          const result = await runRetention(db, { rawMs: parseDuration(config.retentionRaw) });
          if (result.samplesDeleted > 0) {
            app.log.info({ deleted: result.samplesDeleted }, 'old metric samples removed');
          }
          if (vacuumIfDue(db, getSettingNumber(db, LAST_VACUUM_KEY))) {
            setSetting(db, LAST_VACUUM_KEY, String(Date.now()));
            app.log.info('database vacuumed');
          }
        } catch (error) {
          app.log.warn({ err: error }, 'retention run failed');
        }
      })();
    }, RETENTION_INTERVAL_MS);
    retentionTimer.unref();
  }

  const listen = parseListen(config.listen, config.bindLan);
  await app.listen({ host: listen.host, port: listen.port });

  const close = async (): Promise<void> => {
    agentHub.closeAll();
    offlineMonitor.stop();
    sampler.stop();
    appSync.stop();
    backupSchedule?.stop();
    playerRefresh?.stop();
    monitorTimer?.stop();
    alertTimer?.stop();
    updateTimer?.stop();
    registry.close();
    if (retentionTimer) clearInterval(retentionTimer);
    await app.close();
    sqlite.close();
  };

  const loopback =
    listen.host === '127.0.0.1' || listen.host === '::1' || listen.host === 'localhost';
  if (!loopback) {
    app.log.warn(
      `Hearth is answering on ${listen.host}:${listen.port} without TLS. Keep it on your network or put a reverse proxy in front.`,
    );
  }

  const displayHost = listen.host === '0.0.0.0' || listen.host === '::' ? 'localhost' : listen.host;
  return {
    app,
    config,
    url: `http://${displayHost}:${listen.port}`,
    close,
  };
}
