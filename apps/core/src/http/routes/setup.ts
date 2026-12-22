import { count } from 'drizzle-orm';
import { accessSync, constants, statfsSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';

import { setupAdminRequestSchema } from '@hearth/shared';

import { users } from '../../db/schema.js';
import { newId } from '../../ids.js';
import {
  WeakPasswordError,
  assertPasswordAcceptable,
  hashPassword,
} from '../../security/passwords.js';
import { createSession } from '../../security/sessions.js';
import { clientMeta, isSecureRequest, setAuthCookies, toPublicUser } from '../auth.js';
import type { AppContext } from '../context.js';
import { conflict, parseBody, refused } from '../errors.js';

export function registerSetupRoutes(app: FastifyInstance, ctx: AppContext): void {
  const userCount = (): number => ctx.db.select({ value: count() }).from(users).get()?.value ?? 0;

  app.get('/api/v1/setup/status', () => ({
    needsAdmin: userCount() === 0,
    version: ctx.version,
  }));

  /**
   * The "check the machine" step: answers a person can act on, before they
   * have an account. Nothing here is fatal: a warning has a fix line.
   */
  app.get('/api/v1/setup/checks', async () => {
    const checks: { id: string; label: string; ok: boolean; detail: string; fix?: string }[] = [];

    const docker = await ctx.agent.dockerPing().catch(() => ({ ok: false, error: 'No answer' }));
    checks.push({
      id: 'docker',
      label: 'Docker is running',
      ok: docker.ok,
      detail: docker.ok ? 'Docker answered.' : (docker.error ?? 'Docker did not answer.'),
      fix: docker.ok ? undefined : 'Start Docker: sudo systemctl start docker',
    });

    const info = await ctx.agent.hostInfo().catch(() => null);
    const compose = info?.composeVersion?.trim() ?? '';
    checks.push({
      id: 'compose',
      label: 'Docker Compose is installed',
      ok: compose !== '',
      detail: compose || 'Not found.',
      fix: compose
        ? undefined
        : 'Install the Compose plugin: sudo apt-get install docker-compose-plugin',
    });

    let writable: boolean;
    try {
      accessSync(ctx.config.stacksDir, constants.W_OK);
      writable = true;
    } catch {
      writable = false;
    }
    checks.push({
      id: 'stacks',
      label: 'The stacks folder can be written',
      ok: writable,
      detail: ctx.config.stacksDir,
      fix: writable
        ? undefined
        : `Create it and give it to Hearth: sudo install -d -o hearth -g hearth ${ctx.config.stacksDir}`,
    });

    let free: number;
    try {
      const stats = statfsSync(ctx.config.dataDir);
      free = stats.bavail * stats.bsize;
    } catch {
      free = 0;
    }
    const twoGb = 2 * 1024 * 1024 * 1024;
    checks.push({
      id: 'disk',
      label: 'Enough disk space',
      ok: free >= twoGb,
      detail: `${(free / (1024 * 1024 * 1024)).toFixed(1)} GB free.`,
      fix: free >= twoGb ? undefined : 'Free at least 2 GB on the disk Hearth uses.',
    });

    checks.push({
      id: 'port',
      label: 'Hearth is answering',
      ok: true,
      detail: `On ${ctx.config.listen}.`,
    });

    return { checks };
  });

  app.post('/api/v1/setup/admin', async (request, reply) => {
    if (userCount() > 0) {
      throw conflict('SETUP_ALREADY_DONE', 'This machine already has an account. Sign in instead.');
    }

    // The length rule is in the request schema too, but a schema can only say
    // that something was not usable. The sentence that says what to change
    // comes from the password rule, so it runs first.
    const raw: unknown = request.body;
    const given = typeof raw === 'object' && raw !== null && 'password' in raw ? raw.password : '';
    try {
      assertPasswordAcceptable(typeof given === 'string' ? given : '');
    } catch (error) {
      if (error instanceof WeakPasswordError) throw refused('WEAK_PASSWORD', error.message);
      throw error;
    }
    const body = parseBody(setupAdminRequestSchema, request.body);

    const now = Date.now();
    const user = {
      id: newId(),
      email: body.email.trim().toLowerCase(),
      name: body.name.trim(),
      passwordHash: await hashPassword(body.password),
      role: 'admin' as const,
      createdAt: now,
    };

    // The check and the insert run in one transaction: two first-run requests
    // arriving together must not both become an admin.
    ctx.db.transaction((tx) => {
      const existing = tx.select({ value: count() }).from(users).get()?.value ?? 0;
      if (existing > 0) {
        throw conflict(
          'SETUP_ALREADY_DONE',
          'This machine already has an account. Sign in instead.',
        );
      }
      tx.insert(users).values(user).run();
    });

    const session = createSession(ctx.db, user.id, { ...clientMeta(request), now });
    setAuthCookies(reply, isSecureRequest(request, request.protocol), session);
    reply.code(201);
    return { user: toPublicUser(user) };
  });
}
