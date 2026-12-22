import { fileURLToPath } from 'node:url';

import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';

import {
  healthSchema,
  hostDetailSchema,
  hostNowSchema,
  hostSummarySchema,
  metricSeriesSchema,
  versionResponseSchema,
} from '@hearth/shared';

import { users } from '../src/db/schema.js';
import { buildServer } from '../src/http/server.js';
import { newId } from '../src/ids.js';
import { hashPassword } from '../src/security/passwords.js';
import { LOCAL_HOST_ID } from '../src/services/host-service.js';
import { makeContext, makeSample } from './helpers.js';

const ADMIN = { email: 'alex@home.lan', name: 'Alex', password: 'a-long-enough-password' };

async function withServer<T>(run: (app: FastifyInstance) => Promise<T>): Promise<T> {
  const { ctx } = makeContext();
  const app = await buildServer(ctx, { logger: false });
  try {
    return await run(app);
  } finally {
    await app.close();
  }
}

async function signInAsAdmin(app: FastifyInstance): Promise<string> {
  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/setup/admin',
    payload: ADMIN,
  });
  return cookiesFrom(created.headers['set-cookie']);
}

function cookiesFrom(raw: unknown): string {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  return list.map((cookie) => cookie.split(';')[0]).join('; ');
}

describe('first run', () => {
  it('reports that an account is needed, then creates it once', async () => {
    await withServer(async (app) => {
      const before = await app.inject({ url: '/api/v1/setup/status' });
      expect(before.json()).toEqual({ needsAdmin: true, version: '0.0.0' });

      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/setup/admin',
        payload: ADMIN,
      });
      expect(created.statusCode).toBe(201);
      expect(created.json().user).toEqual({
        id: expect.any(String),
        email: ADMIN.email,
        name: ADMIN.name,
        role: 'admin',
      });

      const cookies = cookiesFrom(created.headers['set-cookie']);
      expect(cookies).toContain('hearth_sid=');
      expect(cookies).toContain('hearth_csrf=');

      const again = await app.inject({
        method: 'POST',
        url: '/api/v1/setup/admin',
        payload: { ...ADMIN, email: 'someone@home.lan' },
      });
      expect(again.statusCode).toBe(409);
      expect(again.json().error.code).toBe('SETUP_ALREADY_DONE');

      const after = await app.inject({ url: '/api/v1/setup/status' });
      expect(after.json().needsAdmin).toBe(false);
    });
  });

  it('refuses a password that is too short, in plain words', async () => {
    await withServer(async (app) => {
      const tooShort = await app.inject({
        method: 'POST',
        url: '/api/v1/setup/admin',
        payload: { email: 'a@home.lan', name: 'A', password: 'short' },
      });
      expect(tooShort.statusCode).toBe(422);
      expect(tooShort.json().error).toMatchObject({
        code: 'WEAK_PASSWORD',
        message: 'Use at least 10 characters for the password.',
      });

      // No password at all is the same mistake, and gets the same sentence.
      const missing = await app.inject({
        method: 'POST',
        url: '/api/v1/setup/admin',
        payload: { email: 'a@home.lan', name: 'A' },
      });
      expect(missing.statusCode).toBe(422);
      expect(missing.json().error.code).toBe('WEAK_PASSWORD');

      // Anything else that is not usable is still refused by the schema.
      const noName = await app.inject({
        method: 'POST',
        url: '/api/v1/setup/admin',
        payload: { email: 'a@home.lan', name: '', password: 'a-long-enough-password' },
      });
      expect(noName.statusCode).toBe(400);
      expect(noName.json().error.code).toBe('VALIDATION_FAILED');
      // No account was created by any of the refused requests.
      const status = await app.inject({ url: '/api/v1/setup/status' });
      expect(status.json().needsAdmin).toBe(true);
    });
  });
});

describe('public routes', () => {
  it('answers health and version without a session', async () => {
    await withServer(async (app) => {
      const health = await app.inject({ url: '/api/v1/health' });
      expect(health.statusCode).toBe(200);
      expect(healthSchema.safeParse(health.json()).success).toBe(true);
      expect(health.json().checks.db).toBe('ok');

      const version = await app.inject({ url: '/api/v1/version' });
      expect(versionResponseSchema.safeParse(version.json()).success).toBe(true);
    });
  });

  it('asks for a session everywhere else', async () => {
    await withServer(async (app) => {
      for (const url of [
        '/api/v1/hosts',
        '/api/v1/hosts/local',
        '/api/v1/hosts/local/metrics/now',
        '/api/v1/auth/me',
      ]) {
        const response = await app.inject({ url });
        expect(response.statusCode, url).toBe(401);
        expect(response.json().error.code).toBe('UNAUTHENTICATED');
      }
    });
  });

  it('answers an unknown API path with a plain 404', async () => {
    await withServer(async (app) => {
      const response = await app.inject({ url: '/api/v1/nothing-here' });
      expect(response.statusCode).toBe(404);
      expect(response.json().error.code).toBe('NOT_FOUND');
    });
  });

  it('is degraded until the first reading arrives, then ok', async () => {
    const { ctx } = makeContext();
    const app = await buildServer(ctx, { logger: false });

    try {
      const before = await app.inject({ url: '/api/v1/health' });
      expect(before.json().status).toBe('degraded');
      expect(before.json().checks.agents).toBe('degraded');

      ctx.metrics.record(LOCAL_HOST_ID, makeSample(Date.now()));

      const after = await app.inject({ url: '/api/v1/health' });
      expect(after.json().status).toBe('ok');
      expect(after.json().checks.agents).toBe('ok');
    } finally {
      await app.close();
    }
  });
});

describe('serving the dashboard', () => {
  it('serves the built app and lets the router own unknown paths', async () => {
    const { ctx } = makeContext({
      webRoot: fileURLToPath(new URL('./fixtures/web', import.meta.url)),
    });
    const app = await buildServer(ctx, { logger: false });

    try {
      const index = await app.inject({ url: '/' });
      expect(index.statusCode).toBe(200);
      expect(index.body).toContain('<div id="app">');

      const asset = await app.inject({ url: '/assets/index-test.js' });
      expect(asset.statusCode).toBe(200);
      expect(asset.body).toContain('built web app');

      const unknownPage = await app.inject({
        url: '/machines/local',
        headers: { accept: 'text/html' },
      });
      expect(unknownPage.statusCode).toBe(200);
      expect(unknownPage.body).toContain('<div id="app">');

      const unknownApi = await app.inject({ url: '/api/v1/nothing-here' });
      expect(unknownApi.statusCode).toBe(404);

      // A built asset request cannot climb out of the web root. The fixture one
      // directory up must never be served, whatever the encoding.
      const secret = 'do-not-serve-this-outside-the-web-root';
      for (const url of [
        '/assets/../secret.txt',
        '/assets/%2e%2e/secret.txt',
        '/assets/..%2fsecret.txt',
        '/assets/..%5csecret.txt',
      ]) {
        const escaped = await app.inject({ url });
        expect(escaped.body, url).not.toContain(secret);
      }
    } finally {
      await app.close();
    }
  });

  it('explains itself when the dashboard has not been built', async () => {
    await withServer(async (app) => {
      const response = await app.inject({ url: '/' });
      expect(response.statusCode).toBe(503);
      expect(response.body).toContain('pnpm build');
    });
  });
});

describe('hosts and metrics', () => {
  it('lists the local machine and answers the dashboard shapes', async () => {
    await withServer(async (app) => {
      const cookies = await signInAsAdmin(app);
      const headers = { cookie: cookies };

      const list = await app.inject({ url: '/api/v1/hosts', headers });
      expect(list.statusCode).toBe(200);
      const hosts = list.json();
      expect(hosts).toHaveLength(1);
      expect(hosts[0].id).toBe('local');
      expect(hostSummarySchema.safeParse(hosts[0]).success).toBe(true);

      const detail = await app.inject({ url: '/api/v1/hosts/local', headers });
      expect(hostDetailSchema.safeParse(detail.json()).success).toBe(true);

      const missing = await app.inject({ url: '/api/v1/hosts/nope', headers });
      expect(missing.statusCode).toBe(404);

      const now = await app.inject({ url: '/api/v1/hosts/local/metrics/now', headers });
      expect(now.statusCode).toBe(200);
      expect(hostNowSchema.safeParse(now.json()).success).toBe(true);
      expect(now.json().sample).not.toBeNull();

      const series = await app.inject({ url: '/api/v1/hosts/local/metrics?range=1h', headers });
      expect(series.statusCode).toBe(200);
      expect(metricSeriesSchema.safeParse(series.json()).success).toBe(true);
      expect(series.json().points.length).toBeGreaterThan(0);

      const badRange = await app.inject({ url: '/api/v1/hosts/local/metrics?range=99y', headers });
      expect(badRange.statusCode).toBe(422);
      expect(badRange.json().error.code).toBe('BAD_RANGE');
    });
  });
});

describe('sign-in', () => {
  it('refuses a wrong password without saying which part was wrong', async () => {
    await withServer(async (app) => {
      await signInAsAdmin(app);
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: ADMIN.email, password: 'not-the-password' },
        remoteAddress: '192.0.2.10',
      });
      expect(response.statusCode).toBe(401);
      expect(response.json().error.code).toBe('UNAUTHENTICATED');
      expect(response.json().error.message).toContain('do not match');
    });
  });

  it('accepts the right password and then answers /auth/me', async () => {
    await withServer(async (app) => {
      await signInAsAdmin(app);
      const login = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: ADMIN.email, password: ADMIN.password },
        remoteAddress: '192.0.2.11',
      });
      expect(login.statusCode).toBe(200);

      const cookies = cookiesFrom(login.headers['set-cookie']);
      const me = await app.inject({ url: '/api/v1/auth/me', headers: { cookie: cookies } });
      expect(me.statusCode).toBe(200);
      expect(me.json().permissions).toEqual({ canOperate: true, canAdmin: true });
    });
  });

  it('rate limits after five wrong attempts from one address', async () => {
    await withServer(async (app) => {
      await signInAsAdmin(app);
      const attempt = () =>
        app.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { email: ADMIN.email, password: 'not-the-password' },
          remoteAddress: '203.0.113.9',
        });

      for (let index = 0; index < 5; index += 1) {
        expect((await attempt()).statusCode).toBe(401);
      }

      const limited = await attempt();
      expect(limited.statusCode).toBe(429);
      expect(limited.json().error.code).toBe('RATE_LIMITED');
      expect(limited.headers['retry-after']).toBeDefined();
    });
  });

  it('validates the body before touching the database', async () => {
    await withServer(async (app) => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'not-an-email' },
        remoteAddress: '192.0.2.12',
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('VALIDATION_FAILED');
      expect(response.json().error.detail).toContain('password');
    });
  });

  it('ignores a spoofed X-Forwarded-For unless the proxy is trusted', async () => {
    const { ctx } = makeContext();
    const app = await buildServer(ctx, { logger: false });

    try {
      await signInAsAdmin(app);
      const attempt = (index: number) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { email: ADMIN.email, password: 'not-the-password' },
          remoteAddress: '198.51.100.20',
          headers: { 'x-forwarded-for': `203.0.113.${index}` },
        });

      // A fresh forwarded address on every attempt must not buy a fresh bucket.
      for (let index = 1; index <= 5; index += 1) {
        expect((await attempt(index)).statusCode).toBe(401);
      }
      expect((await attempt(6)).statusCode).toBe(429);
    } finally {
      await app.close();
    }
  });

  it('needs the CSRF header to sign out, and then forgets the session', async () => {
    await withServer(async (app) => {
      const cookies = await signInAsAdmin(app);

      const withoutHeader = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        headers: { cookie: cookies },
      });
      expect(withoutHeader.statusCode).toBe(403);

      const signedOut = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        headers: { cookie: cookies, 'x-hearth-csrf': '1' },
      });
      expect(signedOut.statusCode).toBe(204);

      const me = await app.inject({ url: '/api/v1/auth/me', headers: { cookie: cookies } });
      expect(me.statusCode).toBe(401);
    });
  });

  it('changes the password and signs the other sessions out', async () => {
    await withServer(async (app) => {
      const first = await signInAsAdmin(app);
      const second = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: ADMIN.email, password: ADMIN.password },
      });
      expect(second.statusCode).toBe(200);
      const otherSession = cookiesFrom(second.headers['set-cookie']);

      const wrong = await app.inject({
        method: 'PATCH',
        url: '/api/v1/auth/password',
        headers: { cookie: first, 'x-hearth-csrf': '1' },
        payload: { currentPassword: 'not-the-password', newPassword: 'a-brand-new-password' },
      });
      expect(wrong.statusCode).toBe(422);

      // The request shape already enforces the 10-character minimum.
      const weak = await app.inject({
        method: 'PATCH',
        url: '/api/v1/auth/password',
        headers: { cookie: first, 'x-hearth-csrf': '1' },
        payload: { currentPassword: ADMIN.password, newPassword: 'short' },
      });
      expect(weak.statusCode).toBe(400);

      const changed = await app.inject({
        method: 'PATCH',
        url: '/api/v1/auth/password',
        headers: { cookie: first, 'x-hearth-csrf': '1' },
        payload: { currentPassword: ADMIN.password, newPassword: 'a-brand-new-password' },
      });
      expect(changed.statusCode).toBe(200);

      // This session keeps working; the other one is gone.
      const kept = await app.inject({ url: '/api/v1/auth/me', headers: { cookie: first } });
      expect(kept.statusCode).toBe(200);
      const gone = await app.inject({ url: '/api/v1/auth/me', headers: { cookie: otherSession } });
      expect(gone.statusCode).toBe(401);

      const next = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: ADMIN.email, password: 'a-brand-new-password' },
      });
      expect(next.statusCode).toBe(200);
    });
  });

  it('gives a viewer read access without operator powers', async () => {
    const { ctx } = makeContext();
    ctx.db
      .insert(users)
      .values({
        id: newId(),
        email: 'kid@home.lan',
        name: 'Kid',
        passwordHash: await hashPassword('another-long-password'),
        role: 'viewer',
        createdAt: Date.now(),
      })
      .run();
    const app = await buildServer(ctx, { logger: false });

    try {
      const login = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'kid@home.lan', password: 'another-long-password' },
        remoteAddress: '192.0.2.20',
      });
      const cookies = cookiesFrom(login.headers['set-cookie']);

      expect(
        (await app.inject({ url: '/api/v1/hosts', headers: { cookie: cookies } })).statusCode,
      ).toBe(200);

      const me = await app.inject({ url: '/api/v1/auth/me', headers: { cookie: cookies } });
      expect(me.json().permissions).toEqual({ canOperate: false, canAdmin: false });
    } finally {
      await app.close();
    }
  });
});
