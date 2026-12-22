import { createServer } from 'node:http';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import type { NotificationMessage } from '@hearth/shared';

import { openDatabase } from '../src/db/index.js';
import { alertRules, apps, notifications, stacks } from '../src/db/schema.js';
import { createAlertService } from '../src/services/alert-service.js';
import { createMonitorService, type ProbeResult } from '../src/services/monitor-service.js';
import {
  createNotificationService,
  type NotificationService,
} from '../src/services/notification-service.js';
import { parseImageReference, registryDigest } from '../src/services/registry-digest.js';
import { createUpdateService } from '../src/services/update-service.js';
import { LOCAL_HOST_ID, ensureLocalHost } from '../src/services/host-service.js';
import { storeSample } from '../src/services/metrics-service.js';
import { fakeAgent, makeSample } from './helpers.js';

const secretKey = Buffer.alloc(32, 7);

function memoryDb() {
  const { db } = openDatabase(':memory:');
  ensureLocalHost(db, null);
  return db;
}

describe('notification channels', () => {
  it('sends the same message to a webhook, retries, and records it', async () => {
    const db = memoryDb();
    const received: string[] = [];
    let calls = 0;
    const server = createServer((request, response) => {
      calls += 1;
      let body = '';
      request.on('data', (chunk: Buffer) => {
        body += chunk.toString();
      });
      request.on('end', () => {
        if (calls < 3) {
          response.writeHead(500).end('no');
          return;
        }
        received.push(body);
        response.writeHead(200).end('ok');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      const service = createNotificationService({
        db,
        secretKey,
        retryDelayMs: 0,
        sleep: async () => undefined,
      });
      const channel = service.create({
        name: 'Hook',
        kind: 'webhook',
        config: { url: `http://127.0.0.1:${port}/hook` },
      });
      // The page never sees the URL again.
      expect(channel.config.url).toBe('••••');
      const results = await service.send({ level: 'warning', title: 'Disk', body: 'Nearly full' });
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ ok: true, attempts: 3 });
      expect(calls).toBe(3);
      expect(JSON.parse(received[0] ?? '{}')).toMatchObject({ title: 'Disk', level: 'warning' });
      expect(
        db
          .select()
          .from(notifications)
          .all()
          .map((row) => row.config)
          .join(''),
      ).not.toContain('/hook');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('posts a Telegram message to the bot API', async () => {
    const db = memoryDb();
    const calls: { url: string; body: string }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      calls.push({ url: String(input), body: String(init?.body ?? '') });
      return new Response('{"ok":true}', { status: 200 });
    }) as typeof fetch;
    try {
      const service = createNotificationService({
        db,
        secretKey,
        retryDelayMs: 0,
        sleep: async () => undefined,
      });
      service.create({
        name: 'Telegram',
        kind: 'telegram',
        config: { botToken: '123:abc', chatId: '42' },
      });
      const results = await service.send({ level: 'warning', title: 'Disk', body: 'Nearly full' });
      expect(results[0]).toMatchObject({ ok: true, attempts: 1 });
      expect(calls[0]?.url).toBe('https://api.telegram.org/bot123:abc/sendMessage');
      expect(JSON.parse(calls[0]?.body ?? '{}')).toMatchObject({ chat_id: '42' });
      expect(calls[0]?.body).toContain('Disk');
      // The token is never sent back to the page.
      expect(service.list()[0]?.config.botToken).toBe('••••');
    } finally {
      globalThis.fetch = original;
    }
  });

  it('refuses a channel with no address and keeps a masked secret on update', () => {
    const db = memoryDb();
    const service = createNotificationService({ db, secretKey });
    expect(() => service.create({ name: 'Empty', kind: 'discord', config: {} })).toThrow(
      /Webhook URL/,
    );
    const channel = service.create({
      name: 'Chat',
      kind: 'discord',
      config: { url: 'https://discord.example/api/webhooks/1/x' },
    });
    const updated = service.update(channel.id, {
      name: 'Chat 2',
      config: { url: '••••' },
    });
    expect(updated.name).toBe('Chat 2');
    expect(updated.config.url).toBe('••••');
  });
});

describe('monitors', () => {
  const notifications = (sent: NotificationMessage[]): NotificationService =>
    ({
      send: async (message: NotificationMessage) => {
        sent.push(message);
        return [];
      },
    }) as unknown as NotificationService;

  it('flaps: two failures make it down, two successes bring it back', async () => {
    const db = memoryDb();
    const sent: NotificationMessage[] = [];
    const answers: ProbeResult[] = [
      { ok: false, latencyMs: 1, message: 'refused' },
      { ok: false, latencyMs: 1, message: 'refused' },
      { ok: true, latencyMs: 2 },
      { ok: true, latencyMs: 2 },
    ];
    const service = createMonitorService({
      db,
      hostId: LOCAL_HOST_ID,
      agent: fakeAgent,
      notifications: notifications(sent),
      probe: async () => answers.shift() ?? { ok: true, latencyMs: 1 },
    });
    const monitor = service.create({ name: 'Web', kind: 'http', target: 'http://127.0.0.1/' });
    await service.check(monitor.id);
    expect(service.find(monitor.id).status).toBe('unknown');
    await service.check(monitor.id);
    expect(service.find(monitor.id).status).toBe('down');
    expect(sent.map((message) => message.title)).toEqual(['Web is down']);

    await service.check(monitor.id);
    expect(service.find(monitor.id).status).toBe('down');
    await service.check(monitor.id);
    expect(service.find(monitor.id).status).toBe('up');
    expect(sent.map((message) => message.title)).toEqual(['Web is down', 'Web is back up']);
    expect(service.events(monitor.id, 60_000)).toHaveLength(4);
  });

  it('does not call a first good answer a recovery', async () => {
    const db = memoryDb();
    const sent: NotificationMessage[] = [];
    const service = createMonitorService({
      db,
      hostId: LOCAL_HOST_ID,
      agent: fakeAgent,
      notifications: notifications(sent),
      probe: async () => ({ ok: true, latencyMs: 2 }),
    });
    const monitor = service.create({ name: 'New', kind: 'http', target: 'http://127.0.0.1/' });
    await service.check(monitor.id);
    await service.check(monitor.id);
    expect(service.find(monitor.id).status).toBe('up');
    expect(sent).toEqual([]);
  });

  it('refuses a target that is not an address of its kind', () => {
    const db = memoryDb();
    const service = createMonitorService({ db, hostId: LOCAL_HOST_ID, agent: fakeAgent });
    expect(() => service.create({ name: 'x', kind: 'http', target: 'not a url' })).toThrow(/http/);
    expect(() => service.create({ name: 'x', kind: 'tcp', target: 'host' })).toThrow(/host:port/);
    expect(() => service.create({ name: 'x', kind: 'docker', target: 'missing-app' })).toThrow(
      /Choose an app/,
    );
  });
});

describe('alert rules', () => {
  function cpuRule(db: ReturnType<typeof memoryDb>, forS: number): string {
    const service = createAlertService({ db, now: () => 1_000_000 });
    const rule = service.createRule({
      metric: 'cpu_pct',
      comparison: 'gt',
      threshold: 50,
      forS,
      level: 'warning',
      enabled: true,
    });
    return rule.id;
  }

  it('fires once after for_s and recovers once, surviving a restart', async () => {
    const db = memoryDb();
    let at = 1_000_000;
    const sent: NotificationMessage[] = [];
    const notifications = {
      send: async (message: NotificationMessage) => {
        sent.push(message);
        return [];
      },
    } as unknown as NotificationService;
    const ruleId = cpuRule(db, 60);
    storeSample(db, LOCAL_HOST_ID, makeSample(at, { cpu: { pct: 90, cores: 4 } }));

    const first = createAlertService({ db, notifications, now: () => at });
    await first.evaluate();
    expect(first.active()[0]?.status).toBe('pending');
    at += 61_000;
    await first.evaluate();
    expect(first.active()[0]?.status).toBe('firing');
    expect(sent).toHaveLength(1);
    await first.evaluate();
    expect(sent).toHaveLength(1);

    // A restart keeps alert_state, so the same firing alert is not sent again.
    const again = createAlertService({ db, notifications, now: () => at });
    await again.evaluate();
    expect(sent).toHaveLength(1);

    // A quiet sample clears it with one recovery message.
    storeSample(db, LOCAL_HOST_ID, makeSample(at, { cpu: { pct: 5, cores: 4 } }));
    await again.evaluate();
    expect(again.active()).toEqual([]);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.title).toMatch(/back to normal/);
    expect(db.select().from(alertRules).where(eq(alertRules.id, ruleId)).get()?.threshold).toBe(50);
  });

  it('fires a rule with no delay on the first pass', async () => {
    const db = memoryDb();
    const at = 2_000_000;
    const sent: NotificationMessage[] = [];
    const notifications = {
      send: async (message: NotificationMessage) => {
        sent.push(message);
        return [];
      },
    } as unknown as NotificationService;
    const service = createAlertService({ db, notifications, now: () => at });
    service.createRule({
      metric: 'cpu_pct',
      comparison: 'gt',
      threshold: 50,
      forS: 0,
      level: 'warning',
      enabled: true,
    });
    storeSample(db, LOCAL_HOST_ID, makeSample(at, { cpu: { pct: 90, cores: 4 } }));
    await service.evaluate();
    expect(service.active().map((alert) => alert.status)).toEqual(['firing']);
    expect(sent).toHaveLength(1);
  });
});

describe('image references and updates', () => {
  it('reads registry, repository and tag from every spelling', () => {
    expect(parseImageReference('nginx')).toEqual({
      registry: 'docker.io',
      repository: 'library/nginx',
      tag: 'latest',
      digest: null,
    });
    expect(parseImageReference('ghcr.io/a/b:1.2')).toMatchObject({
      registry: 'ghcr.io',
      repository: 'a/b',
      tag: '1.2',
    });
    expect(parseImageReference('registry.local:5000/x/y')).toMatchObject({
      registry: 'registry.local:5000',
      repository: 'x/y',
      tag: 'latest',
    });
    expect(parseImageReference('nginx@sha256:' + 'a'.repeat(64)).digest).toMatch(/^sha256:/);
  });

  it('follows a bearer challenge and returns the manifest digest', async () => {
    const calls: string[] = [];
    const fakeFetch = (async (input: string | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.startsWith('https://registry-1.docker.io/v2/library/nginx/manifests/')) {
        if (
          !url.includes('?') &&
          calls.filter((call) => call.includes('/manifests/')).length === 1
        ) {
          return new Response('no', {
            status: 401,
            headers: {
              'www-authenticate':
                'Bearer realm="https://auth.docker.io/token",service="registry.docker.io"',
            },
          });
        }
        return new Response('{}', {
          status: 200,
          headers: { 'docker-content-digest': 'sha256:' + 'b'.repeat(64) },
        });
      }
      if (url.startsWith('https://auth.docker.io/token')) {
        return new Response(JSON.stringify({ token: 't' }), { status: 200 });
      }
      return new Response('no', { status: 404 });
    }) as unknown as typeof fetch;
    expect(await registryDigest('nginx:1.27', fakeFetch)).toEqual({
      digest: 'sha256:' + 'b'.repeat(64),
      note: null,
    });
    expect(calls.some((call) => call.startsWith('https://auth.docker.io/token'))).toBe(true);
  });

  it('marks a pinned image and never calls the registry for it', async () => {
    let called = false;
    const result = await registryDigest('nginx@sha256:' + 'c'.repeat(64), (async () => {
      called = true;
      return new Response('no');
    }) as unknown as typeof fetch);
    expect(result.note).toMatch(/pinned/);
    expect(called).toBe(false);
  });

  it('reports an update when the registry digest differs from the local one', async () => {
    const db = memoryDb();
    db.insert(stacks)
      .values({
        id: 's1',
        hostId: LOCAL_HOST_ID,
        name: 'media',
        path: '/opt/hearth/stacks/media',
        composeFile: 'compose.yaml',
        envFile: null,
        source: 'hearth',
        managed: 1,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(apps)
      .values({
        id: 'a1',
        hostId: LOCAL_HOST_ID,
        stackId: 's1',
        name: 'media-web-1',
        displayName: null,
        image: 'nginx:1.27',
        imageDigest: `nginx@sha256:${'d'.repeat(64)}`,
        state: 'running',
        health: 'none',
        exitCode: null,
        portsJson: '[]',
        labelsJson: '{"com.docker.compose.service":"web"}',
        limitsJson: null,
        createdAt: 1,
        startedAt: 1,
        updatedAt: 1,
      })
      .run();
    const service = createUpdateService({
      db,
      // The row has no digest; the agent reads it from the local image.
      agent: { ...fakeAgent, imageDigest: async () => `sha256:${'d'.repeat(64)}` },
      resolveDigest: async () => ({ digest: `sha256:${'e'.repeat(64)}`, note: null }),
    });
    const checks = await service.checkStack('s1');
    expect(checks[0]).toMatchObject({ service: 'web', updateAvailable: true });
    expect(service.summary().count).toBe(1);

    // Two updates in a day leave one "go back", the latest.
    db.update(apps)
      .set({ imageDigest: `nginx@sha256:${'a'.repeat(64)}` })
      .where(eq(apps.id, 'a1'))
      .run();
    service.rememberRollback('s1');
    service.rememberRollback('s1');
    expect(service.rollbacks('s1')).toHaveLength(1);
    expect(service.rollbacks('s1')[0]?.previousImageId).toBe(`sha256:${'a'.repeat(64)}`);

    // The service is gone from Docker: its old check goes too.
    db.delete(apps).where(eq(apps.id, 'a1')).run();
    expect(await service.checkStack('s1')).toEqual([]);
  });
});
