import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { RpcFailure } from '@hearth/agent/rpc';

import { auditLog, games as gamesTable, stacks as stacksTable, users } from '../src/db/schema.js';
import { buildServer } from '../src/http/server.js';
import { newId } from '../src/ids.js';
import { hashPassword } from '../src/security/passwords.js';
import { LOCAL_HOST_ID } from '../src/services/host-service.js';
import { StackInvalid } from '../src/services/stack-service.js';
import { fakeAgent, makeContext, type TestContext } from './helpers.js';

const PASSWORD = 'another-long-password';
const CSRF = { 'x-hearth-csrf': '1' };

describe('hardening that has no other home', () => {
  let app: FastifyInstance | null = null;
  let test: TestContext | null = null;
  const dirs: string[] = [];

  afterEach(async () => {
    if (app) await app.close();
    app = null;
    test?.sqlite.close();
    test = null;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function start(overrides: Partial<TestContext['ctx']> = {}): Promise<TestContext> {
    test = makeContext(overrides);
    app = await buildServer(test.ctx, { logger: false });
    return test;
  }

  async function login(role: 'viewer' | 'operator' | 'admin'): Promise<string> {
    const response = await app!.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: `${role}@home.lan`, password: PASSWORD },
    });
    const raw = response.headers['set-cookie'];
    const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
    return list.map((cookie) => cookie.split(';')[0]).join('; ');
  }

  async function addUsers(): Promise<void> {
    const hash = await hashPassword(PASSWORD);
    for (const role of ['viewer', 'operator', 'admin'] as const) {
      test!.db
        .insert(users)
        .values({
          id: newId(),
          email: `${role}@home.lan`,
          name: role,
          passwordHash: hash,
          role,
          createdAt: Date.now(),
        })
        .run();
    }
  }

  it('says a missing stack folder is missing, instead of failing with a system error', async () => {
    const current = await start();
    const id = newId();
    current.db
      .insert(stacksTable)
      .values({
        id,
        hostId: 'local',
        name: 'gone',
        path: join(tmpdir(), 'hearth-no-such-stack', id),
        composeFile: 'compose.yaml',
        envFile: null,
        source: 'imported',
        managed: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      .run();
    await expect(current.ctx.stacks.adopt(id, {})).rejects.toBeInstanceOf(StackInvalid);
  });

  it('answers 404 for a missing script instead of the app page', async () => {
    const webRoot = mkdtempSync(join(tmpdir(), 'hearth-web-'));
    dirs.push(webRoot);
    writeFileSync(join(webRoot, 'index.html'), '<!doctype html><title>Hearth</title>');
    await start({ webRoot });
    const asset = await app!.inject({ url: '/assets/removed-hash.js' });
    expect(asset.statusCode).toBe(404);
    // A missing icon is not a page either.
    const icon = await app!.inject({ url: '/favicon.ico' });
    expect(icon.statusCode).toBe(404);
    // A page route still gets the app.
    const page = await app!.inject({
      url: '/games/abc',
      headers: { accept: 'text/html' },
    });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('Hearth');
  });

  it('asks Docker for the health check at most once every two seconds', async () => {
    let pings = 0;
    const current = await start({
      agent: {
        ...fakeAgent,
        async dockerPing() {
          pings += 1;
          return { ok: true };
        },
      },
    });
    for (let i = 0; i < 10; i += 1) {
      const response = await app!.inject({ url: '/api/v1/health' });
      expect(response.statusCode).toBe(200);
    }
    expect(pings).toBe(1);
    void current;
  });

  it('records who tried to reach outside a game’s data folder', async () => {
    // The agent's guard refuses the path; only the record of it is under test here.
    await start({
      agent: {
        ...fakeAgent,
        async fsWrite() {
          throw new RpcFailure(
            -32001,
            'That path is outside the part of the disk Hearth may touch.',
          );
        },
      },
    });
    await addUsers();
    const now = Date.now();
    test!.db
      .insert(stacksTable)
      .values({
        id: 'stack-1',
        hostId: LOCAL_HOST_ID,
        name: 'game-family',
        path: join(tmpdir(), 'hearth-unused'),
        composeFile: 'compose.yaml',
        envFile: null,
        source: 'hearth',
        managed: 1,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    test!.db
      .insert(gamesTable)
      .values({
        id: 'game-1',
        hostId: LOCAL_HOST_ID,
        stackId: 'stack-1',
        appId: null,
        templateId: 'minecraft-paper',
        displayName: 'Family server',
        consoleMode: 'rcon',
        rconTransport: 'socket',
        rconHost: '127.0.0.1',
        rconPort: 25566,
        rconSecret: null,
        dataTarget: '/data',
        gamePort: 25565,
        queryPort: null,
        limitsJson: '{"cpus":2,"memoryMb":4096}',
        settings: '{}',
        autoBackup: 0,
        backupKeep: 3,
        createdAt: now,
      })
      .run();
    const operator = await login('operator');
    const response = await app!.inject({
      method: 'PUT',
      url: '/api/v1/games/game-1/files/content',
      headers: { cookie: operator, ...CSRF },
      payload: { path: '../outside.txt', content: 'x' },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('FORBIDDEN_PATH');
    const rows = test!.db
      .select()
      .from(auditLog)
      .all()
      .filter((row) => row.action === 'file.refused');
    // The row names the game, never the path that was tried.
    expect(rows).toHaveLength(1);
    expect(rows[0]!.target).toBe('game-1');
    expect(rows[0]!.detail).toBeNull();
    expect(rows[0]!.userId).not.toBeNull();
  });
});
