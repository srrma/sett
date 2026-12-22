import type { MetricSample } from '@hearth/shared';

import { loadConfig } from '../src/config.js';
import { openDatabase, type AppDatabase, type AppSqlite } from '../src/db/index.js';
import type { AppContext } from '../src/http/context.js';
import { createLoginLimiter } from '../src/security/rate-limit.js';
import { createAppService } from '../src/services/app-service.js';
import { createAlertService } from '../src/services/alert-service.js';
import { createMonitorService } from '../src/services/monitor-service.js';
import { createNotificationService } from '../src/services/notification-service.js';
import { createUpdateService } from '../src/services/update-service.js';
import { createEventBus } from '../src/services/event-bus.js';
import { createGameService } from '../src/services/game-service.js';
import { LOCAL_HOST_ID, ensureLocalHost } from '../src/services/host-service.js';
import { createJobService } from '../src/services/job-service.js';
import { createMetricsService } from '../src/services/metrics-service.js';
import { createStackService } from '../src/services/stack-service.js';
import { createComposeRunner } from '@hearth/agent/docker';
import { loadTemplates } from '@hearth/game-templates';
import { createHostRegistry } from '../src/transport/registry.js';
import type { AgentClient } from '../src/transport/types.js';
import { createEphemeralHubKey } from '../src/security/agent-keys.js';
import { createAgentHub } from '../src/ws/agent.js';

export function makeSample(ts: number, overrides: Partial<MetricSample> = {}): MetricSample {
  return {
    ts,
    cpu: { pct: 34.2, cores: 4 },
    mem: { used: 6_100_000_000, total: 16_000_000_000, available: 9_800_000_000, pct: 38.1 },
    swap: null,
    disk: [
      {
        mount: '/',
        fs: 'ext4',
        total: 500_000_000_000,
        used: 305_000_000_000,
        pct: 61,
        readBps: 1024,
        writeBps: 4096,
      },
    ],
    net: { rxBps: 12_345, txBps: 6_789, interfaces: [] },
    uptimeSec: 103_680,
    tempC: null,
    unavailable: ['swap', 'tempC'],
    ...overrides,
  };
}

export const fakeAgent: AgentClient = {
  async hostInfo() {
    return {
      os: 'Debian GNU/Linux 12',
      kernel: '6.1.0-28-amd64',
      arch: 'x64',
      cpuModel: 'Test CPU',
      cores: 4,
      memTotal: 16_000_000_000,
      dockerVersion: '27.3.1',
      composeVersion: '2.29.7',
      hostname: 'test-machine',
    };
  },
  async statsOnce() {
    return makeSample(Date.now());
  },
  async ping() {
    return { ok: true };
  },
  async dockerPing() {
    return { ok: true };
  },
  async listApps() {
    return [];
  },
  async inspectApp() {
    throw new Error('no docker in this test');
  },
  async startApp() {},
  async stopApp() {},
  async restartApp() {},
  async pauseApp() {},
  async unpauseApp() {},
  async removeApp() {},
  async appLogs() {
    return [];
  },
  async followAppLogs() {
    return { stop() {} };
  },
  async openTerminalApp() {
    throw new Error('no terminal in this test');
  },
  async listeningPorts() {
    return [];
  },
  async sendConsoleInput() {},
  async gameRcon() {
    return '';
  },
  async fsList(_scope: unknown, path: string) {
    return { path, entries: [] };
  },
  async fsRead(_scope: unknown, path: string) {
    return {
      path,
      content: '',
      encoding: 'utf8' as const,
      truncated: false,
      binary: false,
      size: 0,
    };
  },
  async fsWrite() {
    return { ok: true };
  },
  async fsMkdir() {
    return { ok: true };
  },
  async fsRename() {
    return { ok: true };
  },
  async fsDelete() {
    return { ok: true };
  },
  async fsZip() {
    return { ok: true };
  },
  async fsUnzip() {
    return { ok: true };
  },
  async gameConfigRead() {
    return { raw: '', document: null };
  },
  async gameConfigWrite() {
    return { ok: true };
  },
  async backupCreate() {
    return { path: '', bytes: 0 };
  },
  async backupDelete() {},
  async backupPrune() {
    return [];
  },
  async backupRestore() {
    return { previousDataPath: null };
  },
  async fsUpload() {
    return { ok: true };
  },
  async fsDownload() {
    return { stop() {} };
  },
  async tagImage() {},
  async imageDigest() {
    return null;
  },
  async appStats() {
    const now = Date.now();
    return {
      ts: now,
      cpuPct: 0,
      memUsed: 0,
      memLimit: null,
      netRxBps: 0,
      netTxBps: 0,
      blkReadBps: 0,
      blkWriteBps: 0,
      rxTotal: 0,
      txTotal: 0,
      readTotal: 0,
      writeTotal: 0,
    };
  },
};

export type TestContext = { ctx: AppContext; db: AppDatabase; sqlite: AppSqlite };

export function makeContext(overrides: Partial<AppContext> = {}): TestContext {
  const { sqlite, db } = openDatabase(':memory:');
  const metrics = createMetricsService(db);
  ensureLocalHost(db, null);
  const agent = overrides.agent ?? fakeAgent;
  const events = overrides.events ?? createEventBus();
  const jobs = overrides.jobs ?? createJobService({ events });
  const apps =
    overrides.apps ??
    createAppService({ db, agent, hostId: LOCAL_HOST_ID, stacksDir: '/opt/hearth/stacks', events });
  const stacks =
    overrides.stacks ??
    createStackService({
      db,
      agent,
      hostId: LOCAL_HOST_ID,
      stacksDir: '/opt/hearth/stacks',
      compose: createComposeRunner(),
      jobs,
    });

  const registry = createHostRegistry({
    db,
    metrics,
    events,
    jobs,
    stacksDir: '/opt/hearth/stacks',
  });
  registry.registerLocal({
    hostId: LOCAL_HOST_ID,
    client: agent,
    apps,
    stacks,
    games: createGameService({
      db,
      secretKey: Buffer.alloc(32, 7),
      templates: loadTemplates(),
      stacks,
      stacksDir: '/opt/hearth/stacks',
      agent,
      hostId: LOCAL_HOST_ID,
      events,
    }),
  });
  const hubKey = overrides.hubKey ?? createEphemeralHubKey();
  const agentHub = overrides.agentHub ?? createAgentHub({ db, events, registry, hubKey });
  const secretKey = Buffer.alloc(32, 7);
  const notifications = createNotificationService({
    db,
    secretKey,
    retryDelayMs: 0,
    sleep: async () => undefined,
  });
  const monitors = createMonitorService({
    db,
    hostId: LOCAL_HOST_ID,
    agent,
    notifications,
    probe: async () => ({ ok: true, latencyMs: 3 }),
  });
  const alerts = createAlertService({ db, notifications });
  const updates = createUpdateService({
    db,
    resolveDigest: async () => ({ digest: null, note: 'Not checked in this test.' }),
  });

  const ctx: AppContext = {
    config: loadConfig({ HEARTH_DATA_DIR: ':memory:' }),
    db,
    secretKey,
    metrics,
    apps,
    stacks,
    jobs,
    events,
    agent,
    registry,
    hubKey,
    agentHub,
    limiter: createLoginLimiter(),
    version: '0.0.0',
    webRoot: null,
    ops: { monitors, alerts, notifications, updates },
    ...overrides,
  };

  return { ctx, db, sqlite };
}

export { LOCAL_HOST_ID };
