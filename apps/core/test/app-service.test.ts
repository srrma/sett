import type { ContainerDetail, ContainerSummary } from '@hearth/agent/docker';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';

import { openDatabase, type AppDatabase } from '../src/db/index.js';
import { apps as appsTable, auditLog, stacks } from '../src/db/schema.js';
import { LOCAL_HOST_ID, ensureLocalHost } from '../src/services/host-service.js';
import { AppNotFound, createAppService } from '../src/services/app-service.js';
import type { AgentClient } from '../src/transport/types.js';

const web: ContainerSummary = {
  id: 'web-container',
  name: 'm2web',
  image: 'nginx:1.27-alpine',
  imageDigest: null,
  state: 'running',
  health: 'healthy',
  exitCode: null,
  ports: [{ privatePort: 80, publicPort: 18080, type: 'tcp' }],
  labels: {
    'com.docker.compose.project': 'media',
    'com.docker.compose.project.working_dir': '/srv/media',
  },
  createdAt: 1_765_000_000_000,
  startedAt: null,
};

const crash: ContainerSummary = {
  ...web,
  id: 'crash-container',
  name: 'm2crash',
  image: 'busybox:1.36',
  state: 'exited',
  health: 'none',
  exitCode: 3,
  ports: [],
  labels: {},
};

function dockerAgent(
  initial: ContainerSummary[],
): AgentClient & { containers: ContainerSummary[] } {
  const agent = {
    containers: initial.map((entry) => ({ ...entry })),
    async hostInfo() {
      throw new Error('unused');
    },
    async statsOnce() {
      throw new Error('unused');
    },
    async ping() {
      return { ok: true };
    },
    async dockerPing() {
      return { ok: true };
    },
    async listApps() {
      return agent.containers;
    },
    async inspectApp(id: string): Promise<ContainerDetail> {
      const found = agent.containers.find((entry) => entry.id === id);
      if (!found) throw new Error('missing');
      return {
        ...found,
        limits: { nanoCpus: null, memory: 512_000_000, memorySwap: null, pidsLimit: null },
        env: [],
        mounts: [],
      };
    },
    async startApp(id: string) {
      const found = agent.containers.find((entry) => entry.id === id);
      if (found) found.state = 'running';
    },
    async stopApp(id: string) {
      const found = agent.containers.find((entry) => entry.id === id);
      if (found) found.state = 'exited';
    },
    async restartApp() {},
    async pauseApp(id: string) {
      const found = agent.containers.find((entry) => entry.id === id);
      if (found) found.state = 'paused';
    },
    async unpauseApp(id: string) {
      const found = agent.containers.find((entry) => entry.id === id);
      if (found) found.state = 'running';
    },
    async removeApp(id: string) {
      agent.containers = agent.containers.filter((entry) => entry.id !== id);
    },
    async appLogs() {
      return [{ stream: 'stdout' as const, text: 'hello' }];
    },
    async followAppLogs() {
      return { stop() {} };
    },
    async openTerminalApp() {
      throw new Error('unused');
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
      return {
        ts: Date.now(),
        cpuPct: 12.5,
        memUsed: 50_000_000,
        memLimit: 512_000_000,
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
  return agent;
}

describe('the app list is a cache of Docker', () => {
  let db: AppDatabase;

  beforeEach(() => {
    db = openDatabase(':memory:').db;
    ensureLocalHost(db, null);
  });

  it('reconciles containers and their compose stacks', async () => {
    const agent = dockerAgent([web, crash]);
    const service = createAppService({
      db,
      agent,
      hostId: LOCAL_HOST_ID,
      stacksDir: '/opt/hearth/stacks',
    });

    await service.sync();

    const apps = service.list();
    expect(apps.map((app) => app.name)).toEqual(['m2crash', 'm2web']);
    const webRow = apps.find((app) => app.name === 'm2web');
    expect(webRow).toMatchObject({
      stackName: 'media',
      stackManaged: false,
      state: 'running',
      health: 'healthy',
    });
    expect(db.select().from(stacks).all()).toHaveLength(1);
  });

  it('keeps the start time current after a container restarts', async () => {
    const agent = dockerAgent([{ ...web, startedAt: 1000 }]);
    const service = createAppService({
      db,
      agent,
      hostId: LOCAL_HOST_ID,
      stacksDir: '/opt/hearth/stacks',
    });
    await service.sync();
    expect(service.find(web.id)?.startedAt).toBe(1000);

    agent.containers = [{ ...web, startedAt: 2000 }];
    await service.sync();
    expect(service.find(web.id)?.startedAt).toBe(2000);
  });

  it('drops a container that vanished and keeps its display name on the rest', async () => {
    const agent = dockerAgent([web, crash]);
    const service = createAppService({
      db,
      agent,
      hostId: LOCAL_HOST_ID,
      stacksDir: '/opt/hearth/stacks',
    });
    await service.sync();

    // A name the owner set must survive a rescan.
    db.update(appsTable).set({ displayName: 'Web' }).where(eq(appsTable.id, web.id)).run();
    agent.containers = [web];
    await service.sync();

    expect(service.list()).toHaveLength(1);
    expect(service.list()[0]?.displayName).toBe('Web');
    expect(
      db
        .select()
        .from(auditLog)
        .all()
        .some((row) => row.action === 'app.vanished'),
    ).toBe(true);
  });

  it('records a container recreated under the same name as a recreate, not a removal', async () => {
    const agent = dockerAgent([web]);
    const service = createAppService({
      db,
      agent,
      hostId: LOCAL_HOST_ID,
      stacksDir: '/opt/hearth/stacks',
    });
    await service.sync();

    // What compose does after an image pull: same name, new container id.
    agent.containers = [{ ...web, id: 'web-container-new' }];
    await service.sync();

    const actions = db
      .select()
      .from(auditLog)
      .all()
      .map((row) => row.action);
    expect(actions).toContain('app.recreated');
    expect(actions).not.toContain('app.vanished');
  });

  it('refuses to remove a container that belongs to a stack', async () => {
    const stacked = {
      ...web,
      labels: {
        'com.docker.compose.project': 'media',
        'com.docker.compose.project.working_dir': '/opt/hearth/stacks/media',
      },
    };
    const agent = dockerAgent([stacked]);
    const service = createAppService({
      db,
      agent,
      hostId: LOCAL_HOST_ID,
      stacksDir: '/opt/hearth/stacks',
    });
    await service.sync();
    expect(service.list()[0]?.stackManaged).toBe(true);

    await expect(service.act(stacked.id, 'remove')).rejects.toMatchObject({
      code: 'APP_IN_STACK',
    });
  });

  it('stops an app, updates the cache and writes an audit row', async () => {
    const agent = dockerAgent([web]);
    const service = createAppService({
      db,
      agent,
      hostId: LOCAL_HOST_ID,
      stacksDir: '/opt/hearth/stacks',
    });
    await service.sync();

    const result = await service.act(web.id, 'stop', { userId: 'u1', ip: '192.0.2.5' });

    expect(result.state).toBe('exited');
    const row = db
      .select()
      .from(auditLog)
      .all()
      .find((entry) => entry.action === 'app.stop');
    expect(row).toMatchObject({ target: 'm2web', userId: 'u1', ip: '192.0.2.5' });
  });

  it('refuses a start when the app already runs', async () => {
    const agent = dockerAgent([web]);
    const service = createAppService({
      db,
      agent,
      hostId: LOCAL_HOST_ID,
      stacksDir: '/opt/hearth/stacks',
    });
    await service.sync();

    await expect(service.act(web.id, 'start')).rejects.toMatchObject({
      code: 'APP_ALREADY_RUNNING',
    });
  });

  it('answers a missing app with its own error, not a crash', async () => {
    const service = createAppService({
      db,
      agent: dockerAgent([]),
      hostId: LOCAL_HOST_ID,
      stacksDir: '/opt/hearth/stacks',
    });
    await expect(service.detail('gone')).rejects.toBeInstanceOf(AppNotFound);
  });

  it('takes limits from inspect, not the empty placeholder column', async () => {
    const agent = dockerAgent([web]);
    const service = createAppService({
      db,
      agent,
      hostId: LOCAL_HOST_ID,
      stacksDir: '/opt/hearth/stacks',
    });
    await service.sync();

    const detail = await service.detail(web.id);
    expect(detail.limits.memory).toBe(512_000_000);
  });

  it('runs one reconciliation even when two callers ask at once', async () => {
    const agent = dockerAgent([web]);
    let lists = 0;
    const counting = {
      ...agent,
      async listApps() {
        lists += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return agent.containers;
      },
    };
    const service = createAppService({
      db,
      agent: counting,
      hostId: LOCAL_HOST_ID,
      stacksDir: '/opt/hearth/stacks',
    });

    await Promise.all([service.sync(), service.sync()]);
    expect(lists).toBe(1);
  });

  it('does not call the last sample current once the app stopped', async () => {
    const agent = dockerAgent([web]);
    const service = createAppService({
      db,
      agent,
      hostId: LOCAL_HOST_ID,
      stacksDir: '/opt/hearth/stacks',
    });
    await service.sync();
    await service.act(web.id, 'stop');

    expect(service.list({ withStats: true })[0]?.stats).toBeNull();
    const stats = await service.stats(web.id, '1h');
    expect(stats.current).toBeNull();
    expect(stats.points).toHaveLength(1);
  });

  it('keeps samples older than the range out of the answer', async () => {
    const agent = dockerAgent([web]);
    const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000;
    const old: AgentClient = {
      ...agent,
      async appStats() {
        return { ...(await agent.appStats(web.id)), ts: twoHoursAgo };
      },
    };
    const service = createAppService({
      db,
      agent: old,
      hostId: LOCAL_HOST_ID,
      stacksDir: '/opt/hearth/stacks',
    });
    await service.sync();

    const stats = await service.stats(web.id, '1h');
    expect(stats.points).toHaveLength(0);
    expect(stats.current).toBeNull();
  });

  it('keeps per-app stats in five-minute buckets', async () => {
    const agent = dockerAgent([web]);
    const service = createAppService({
      db,
      agent,
      hostId: LOCAL_HOST_ID,
      stacksDir: '/opt/hearth/stacks',
    });
    await service.sync();

    const stats = await service.stats(web.id, '1h');

    expect(stats.step).toBe(300);
    expect(stats.current).toMatchObject({ cpuPct: 12.5 });
    expect(stats.points).toHaveLength(1);
    expect(stats.points[0]).toMatchObject({ cpuPctAvg: 12.5, cpuPctMax: 12.5 });
  });
});
