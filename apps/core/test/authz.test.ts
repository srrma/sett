import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';

import { users } from '../src/db/schema.js';
import { buildServer } from '../src/http/server.js';
import { newId } from '../src/ids.js';
import { hashPassword } from '../src/security/passwords.js';
import { makeContext } from './helpers.js';

type Role = 'viewer' | 'operator' | 'admin';
type Entry = {
  method: string;
  url: string;
  /** Minimum role, or 'public' for routes without a session check. */
  access: Role | 'public' | 'session';
  sample: string;
  body?: Record<string, unknown>;
  csrf?: boolean;
};

const PASSWORD = 'a-long-test-password';

const MATRIX: Entry[] = [
  { method: 'GET', url: '/api/v1/health', access: 'public', sample: '/api/v1/health' },
  { method: 'GET', url: '/api/v1/version', access: 'public', sample: '/api/v1/version' },
  { method: 'GET', url: '/api/v1/setup/status', access: 'public', sample: '/api/v1/setup/status' },
  { method: 'GET', url: '/api/v1/setup/checks', access: 'public', sample: '/api/v1/setup/checks' },
  {
    method: 'POST',
    url: '/api/v1/setup/admin',
    access: 'public',
    sample: '/api/v1/setup/admin',
    body: {},
  },
  { method: 'GET', url: '/install-agent.sh', access: 'public', sample: '/install-agent.sh' },
  {
    method: 'POST',
    url: '/api/v1/auth/login',
    access: 'public',
    sample: '/api/v1/auth/login',
    body: {},
  },
  { method: 'GET', url: '/api/v1/agent', access: 'public', sample: '/api/v1/agent' },
  { method: 'GET', url: '/api/v1/ws/events', access: 'session', sample: '/api/v1/ws/events' },
  { method: 'GET', url: '/api/v1/ws/stream', access: 'session', sample: '/api/v1/ws/stream' },
  {
    method: 'POST',
    url: '/api/v1/auth/logout',
    access: 'session',
    sample: '/api/v1/auth/logout',
    csrf: true,
  },
  { method: 'GET', url: '/api/v1/auth/me', access: 'viewer', sample: '/api/v1/auth/me' },

  { method: 'GET', url: '/api/v1/hosts', access: 'viewer', sample: '/api/v1/hosts' },
  { method: 'GET', url: '/api/v1/hosts/:id', access: 'viewer', sample: '/api/v1/hosts/local' },
  {
    method: 'GET',
    url: '/api/v1/hosts/:id/metrics/now',
    access: 'viewer',
    sample: '/api/v1/hosts/local/metrics/now',
  },
  {
    method: 'GET',
    url: '/api/v1/hosts/:id/metrics',
    access: 'viewer',
    sample: '/api/v1/hosts/local/metrics?range=1h',
  },
  {
    method: 'GET',
    url: '/api/v1/hosts/:id/apps',
    access: 'viewer',
    sample: '/api/v1/hosts/local/apps',
  },
  { method: 'GET', url: '/api/v1/apps/:appId', access: 'viewer', sample: '/api/v1/apps/missing' },
  {
    method: 'GET',
    url: '/api/v1/apps/:appId/logs',
    access: 'viewer',
    sample: '/api/v1/apps/missing/logs',
  },
  {
    method: 'GET',
    url: '/api/v1/apps/:appId/stats',
    access: 'viewer',
    sample: '/api/v1/apps/missing/stats',
  },
  {
    method: 'GET',
    url: '/api/v1/hosts/:id/stacks',
    access: 'viewer',
    sample: '/api/v1/hosts/local/stacks',
  },
  { method: 'GET', url: '/api/v1/stacks/:id', access: 'viewer', sample: '/api/v1/stacks/missing' },
  {
    method: 'GET',
    url: '/api/v1/stacks/:id/logs',
    access: 'viewer',
    sample: '/api/v1/stacks/missing/logs',
  },
  { method: 'GET', url: '/api/v1/jobs/:id', access: 'viewer', sample: '/api/v1/jobs/missing' },

  {
    method: 'POST',
    url: '/api/v1/hosts/pairing',
    access: 'admin',
    sample: '/api/v1/hosts/pairing',
    body: { name: 'node' },
    csrf: true,
  },
  {
    method: 'PATCH',
    url: '/api/v1/hosts/:id',
    access: 'admin',
    sample: '/api/v1/hosts/local',
    body: { name: 'Home' },
    csrf: true,
  },
  {
    method: 'DELETE',
    url: '/api/v1/hosts/:id',
    access: 'admin',
    sample: '/api/v1/hosts/local',
    csrf: true,
  },
  {
    method: 'POST',
    url: '/api/v1/apps/:appId/:action',
    access: 'operator',
    sample: '/api/v1/apps/missing/start',
    body: {},
    csrf: true,
  },
  {
    method: 'DELETE',
    url: '/api/v1/apps/:appId',
    access: 'admin',
    sample: '/api/v1/apps/missing',
    body: {},
    csrf: true,
  },
  {
    method: 'POST',
    url: '/api/v1/hosts/:id/stacks',
    access: 'operator',
    sample: '/api/v1/hosts/local/stacks',
    body: {},
    csrf: true,
  },
  {
    method: 'PUT',
    url: '/api/v1/stacks/:id',
    access: 'operator',
    sample: '/api/v1/stacks/missing',
    body: {},
    csrf: true,
  },
  {
    method: 'POST',
    url: '/api/v1/stacks/:id/adopt',
    access: 'admin',
    sample: '/api/v1/stacks/missing/adopt',
    csrf: true,
  },
  ...(['up', 'down', 'restart', 'pull', 'update'] as const).map((action): Entry => ({
    method: 'POST',
    url: `/api/v1/stacks/:id/${action}`,
    access: 'operator',
    sample: `/api/v1/stacks/missing/${action}`,
    body: {},
    csrf: true,
  })),
  {
    method: 'DELETE',
    url: '/api/v1/stacks/:id',
    access: 'admin',
    sample: '/api/v1/stacks/missing',
    body: { confirm: true, deleteFiles: false },
    csrf: true,
  },

  {
    method: 'GET',
    url: '/api/v1/games/templates',
    access: 'viewer',
    sample: '/api/v1/games/templates',
  },
  {
    method: 'GET',
    url: '/api/v1/hosts/:id/games',
    access: 'viewer',
    sample: '/api/v1/hosts/local/games',
  },
  {
    method: 'POST',
    url: '/api/v1/hosts/:id/games',
    access: 'operator',
    sample: '/api/v1/hosts/local/games',
    body: {},
    csrf: true,
  },
  { method: 'GET', url: '/api/v1/games/:id', access: 'viewer', sample: '/api/v1/games/missing' },
  {
    method: 'GET',
    url: '/api/v1/games/:id/players',
    access: 'viewer',
    sample: '/api/v1/games/missing/players',
  },
  {
    method: 'GET',
    url: '/api/v1/games/:id/files',
    access: 'viewer',
    sample: '/api/v1/games/missing/files',
  },
  {
    method: 'GET',
    url: '/api/v1/games/:id/files/content',
    access: 'viewer',
    sample: '/api/v1/games/missing/files/content?path=a',
  },
  {
    method: 'GET',
    url: '/api/v1/games/:id/files/download',
    access: 'viewer',
    sample: '/api/v1/games/missing/files/download?path=a',
  },
  {
    method: 'POST',
    url: '/api/v1/games/:id/files/upload',
    access: 'operator',
    sample: '/api/v1/games/missing/files/upload?path=a',
    csrf: true,
  },
  {
    method: 'GET',
    url: '/api/v1/games/:id/config',
    access: 'viewer',
    sample: '/api/v1/games/missing/config',
  },
  {
    method: 'PUT',
    url: '/api/v1/games/:id/config',
    access: 'operator',
    sample: '/api/v1/games/missing/config',
    body: {},
    csrf: true,
  },
  ...(['start', 'stop', 'restart'] as const).map((action): Entry => ({
    method: 'POST',
    url: `/api/v1/games/:id/${action}`,
    access: 'operator',
    sample: `/api/v1/games/missing/${action}`,
    body: {},
    csrf: true,
  })),
  {
    method: 'POST',
    url: '/api/v1/games/:id/limits',
    access: 'operator',
    sample: '/api/v1/games/missing/limits',
    body: {},
    csrf: true,
  },
  {
    method: 'POST',
    url: '/api/v1/games/:id/command',
    access: 'operator',
    sample: '/api/v1/games/missing/command',
    body: { command: 'list' },
    csrf: true,
  },
  {
    method: 'PUT',
    url: '/api/v1/games/:id/files/content',
    access: 'operator',
    sample: '/api/v1/games/missing/files/content',
    body: {},
    csrf: true,
  },
  {
    method: 'POST',
    url: '/api/v1/games/:id/files',
    access: 'operator',
    sample: '/api/v1/games/missing/files',
    body: {},
    csrf: true,
  },
  {
    method: 'DELETE',
    url: '/api/v1/games/:id',
    access: 'admin',
    sample: '/api/v1/games/missing',
    body: {},
    csrf: true,
  },
  {
    method: 'GET',
    url: '/api/v1/games/:id/backups',
    access: 'viewer',
    sample: '/api/v1/games/missing/backups',
  },
  {
    method: 'POST',
    url: '/api/v1/games/:id/backups',
    access: 'operator',
    sample: '/api/v1/games/missing/backups',
    body: {},
    csrf: true,
  },
  {
    method: 'POST',
    url: '/api/v1/games/:id/backups/:backupId/restore',
    access: 'admin',
    sample: '/api/v1/games/missing/backups/missing/restore',
    body: { confirm: true },
    csrf: true,
  },
  {
    method: 'DELETE',
    url: '/api/v1/games/:id/backups/:backupId',
    access: 'admin',
    sample: '/api/v1/games/missing/backups/missing',
    csrf: true,
  },
  {
    method: 'PATCH',
    url: '/api/v1/games/:id/backup-settings',
    access: 'operator',
    sample: '/api/v1/games/missing/backup-settings',
    body: {},
    csrf: true,
  },
  // Monitors, alerts, notifications, updates and the activity feed.
  { method: 'GET', url: '/api/v1/monitors', access: 'viewer', sample: '/api/v1/monitors' },
  {
    method: 'POST',
    url: '/api/v1/monitors',
    access: 'operator',
    sample: '/api/v1/monitors',
    body: {},
    csrf: true,
  },
  {
    method: 'PUT',
    url: '/api/v1/monitors/:id',
    access: 'operator',
    sample: '/api/v1/monitors/missing',
    body: {},
    csrf: true,
  },
  {
    method: 'DELETE',
    url: '/api/v1/monitors/:id',
    access: 'operator',
    sample: '/api/v1/monitors/missing',
    csrf: true,
  },
  {
    method: 'GET',
    url: '/api/v1/monitors/:id/events',
    access: 'viewer',
    sample: '/api/v1/monitors/missing/events',
  },
  {
    method: 'POST',
    url: '/api/v1/monitors/:id/check',
    access: 'operator',
    sample: '/api/v1/monitors/missing/check',
    csrf: true,
  },
  { method: 'GET', url: '/api/v1/alert-rules', access: 'viewer', sample: '/api/v1/alert-rules' },
  {
    method: 'POST',
    url: '/api/v1/alert-rules',
    access: 'admin',
    sample: '/api/v1/alert-rules',
    body: {},
    csrf: true,
  },
  {
    method: 'PUT',
    url: '/api/v1/alert-rules/:id',
    access: 'admin',
    sample: '/api/v1/alert-rules/missing',
    body: {},
    csrf: true,
  },
  {
    method: 'DELETE',
    url: '/api/v1/alert-rules/:id',
    access: 'admin',
    sample: '/api/v1/alert-rules/missing',
    csrf: true,
  },
  {
    method: 'GET',
    url: '/api/v1/alerts/active',
    access: 'viewer',
    sample: '/api/v1/alerts/active',
  },
  {
    method: 'GET',
    url: '/api/v1/notifications',
    access: 'admin',
    sample: '/api/v1/notifications',
  },
  {
    method: 'POST',
    url: '/api/v1/notifications',
    access: 'admin',
    sample: '/api/v1/notifications',
    body: {},
    csrf: true,
  },
  {
    method: 'PUT',
    url: '/api/v1/notifications/:id',
    access: 'admin',
    sample: '/api/v1/notifications/missing',
    body: {},
    csrf: true,
  },
  {
    method: 'DELETE',
    url: '/api/v1/notifications/:id',
    access: 'admin',
    sample: '/api/v1/notifications/missing',
    csrf: true,
  },
  {
    method: 'POST',
    url: '/api/v1/notifications/:id/test',
    access: 'admin',
    sample: '/api/v1/notifications/missing/test',
    csrf: true,
  },
  { method: 'GET', url: '/api/v1/updates', access: 'viewer', sample: '/api/v1/updates' },
  {
    method: 'GET',
    url: '/api/v1/stacks/:id/updates',
    access: 'viewer',
    sample: '/api/v1/stacks/missing/updates',
  },
  {
    method: 'POST',
    url: '/api/v1/stacks/:id/check-updates',
    access: 'operator',
    sample: '/api/v1/stacks/missing/check-updates',
    csrf: true,
  },
  {
    method: 'GET',
    url: '/api/v1/stacks/:id/rollbacks',
    access: 'admin',
    sample: '/api/v1/stacks/missing/rollbacks',
  },
  {
    method: 'POST',
    url: '/api/v1/stacks/:id/rollback',
    access: 'admin',
    sample: '/api/v1/stacks/missing/rollback',
    csrf: true,
  },
  {
    method: 'POST',
    url: '/api/v1/apps/:appId/update',
    access: 'operator',
    sample: '/api/v1/apps/missing/update',
    csrf: true,
  },
  { method: 'GET', url: '/api/v1/events', access: 'viewer', sample: '/api/v1/events' },
  {
    method: 'PATCH',
    url: '/api/v1/auth/password',
    access: 'viewer',
    sample: '/api/v1/auth/password',
    body: {},
    csrf: true,
  },
];

const RANK: Record<Role, number> = { viewer: 1, operator: 2, admin: 3 };

function cookiesFrom(raw: unknown): string {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  return list.map((cookie) => cookie.split(';')[0]).join('; ');
}

function registeredRoutes(app: FastifyInstance): Set<string> {
  const tree = app.printRoutes({ commonPrefix: false });
  const found = new Set<string>();
  const stack: string[] = [];
  for (const line of tree.split('\n')) {
    const branch = /^((?:│ {3}| {4})*)(?:├── |└── )(.*)$/.exec(line);
    if (!branch) continue;
    const depth = branch[1]!.length / 4;
    const match = /^(\S+)\s+\(([A-Z, ]+)\)$/.exec(branch[2]!);
    if (!match) continue;
    const segment = match[1]!;
    const parent = depth > 0 ? (stack[depth - 1] ?? '') : '';
    const full = `${parent}${segment}`.replace(/\/+/g, '/');
    stack[depth] = full;
    for (const method of match[2]!.split(',').map((value) => value.trim())) {
      if (method === 'HEAD') continue;
      found.add(`${method} ${full}`);
    }
  }
  return found;
}

async function signIn(app: FastifyInstance, email: string): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { email, password: PASSWORD },
  });
  expect(response.statusCode).toBe(200);
  return cookiesFrom(response.headers['set-cookie']);
}

describe('authorization matrix', () => {
  it('covers every registered route', async () => {
    const { ctx } = makeContext();
    const app = await buildServer(ctx, { logger: false });
    await app.ready();
    try {
      const registered = registeredRoutes(app);
      const expected = new Set(MATRIX.map((entry) => `${entry.method} ${entry.url}`));
      expect([...registered].sort()).toEqual([...expected].sort());
    } finally {
      await app.close();
    }
  });

  it('answers 401 without a session on every route that is not public', async () => {
    const { ctx } = makeContext();
    const app = await buildServer(ctx, { logger: false });
    try {
      for (const entry of MATRIX) {
        if (entry.access === 'public' || entry.url.startsWith('/api/v1/ws/')) continue;
        if (entry.url === '/api/v1/auth/logout') continue;
        const response = await app.inject({
          method: entry.method as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
          url: entry.sample,
          headers: entry.csrf ? { 'x-hearth-csrf': '1' } : {},
          ...(entry.body !== undefined ? { payload: entry.body } : {}),
        });
        expect(response.statusCode, `${entry.method} ${entry.sample}`).toBe(401);
      }
    } finally {
      await app.close();
    }
  }, 60_000);

  it('enforces the role matrix for reading and mutating routes', async () => {
    const { ctx, db } = makeContext();
    const app = await buildServer(ctx, { logger: false });
    const setup = await app.inject({
      method: 'POST',
      url: '/api/v1/setup/admin',
      payload: { email: 'admin@home.lan', name: 'Admin', password: PASSWORD },
    });
    expect(setup.statusCode).toBe(201);
    const now = Date.now();
    const passwordHash = await hashPassword(PASSWORD);
    for (const role of ['viewer', 'operator'] as const) {
      db.insert(users)
        .values({
          id: newId(),
          email: `${role}@home.lan`,
          name: role,
          passwordHash,
          role,
          createdAt: now,
        })
        .run();
    }
    const cookies: Record<Role, string> = {
      admin: cookiesFrom(setup.headers['set-cookie']),
      operator: await signIn(app, 'operator@home.lan'),
      viewer: await signIn(app, 'viewer@home.lan'),
    };

    try {
      for (const entry of MATRIX) {
        if (entry.access === 'public' || entry.url.startsWith('/api/v1/ws/')) continue;
        if (entry.url === '/api/v1/auth/logout') continue;
        for (const role of ['viewer', 'operator', 'admin'] as const) {
          const response = await app.inject({
            method: entry.method as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
            url: entry.sample,
            headers: {
              cookie: cookies[role],
              ...(entry.csrf ? { 'x-hearth-csrf': '1' } : {}),
            },
            ...(entry.body !== undefined ? { payload: entry.body } : {}),
            remoteAddress: '192.0.2.50',
          });
          const label = `${role} ${entry.method} ${entry.sample}`;
          if (entry.access === 'session') {
            expect(response.statusCode, label).not.toBe(401);
            continue;
          }
          if (RANK[role] < RANK[entry.access]) {
            expect(response.statusCode, label).toBe(403);
          } else {
            expect(response.statusCode, label).not.toBe(401);
            expect(response.statusCode, label).not.toBe(403);
          }
        }
      }
    } finally {
      await app.close();
    }
  }, 60_000);
});
