import { and, eq, ne } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';

import {
  changePasswordRequestSchema,
  loginRequestSchema,
  type Role,
  type User,
} from '@hearth/shared';

import { sessions, users } from '../../db/schema.js';
import {
  WeakPasswordError,
  assertPasswordAcceptable,
  hashPassword,
  verifyPassword,
} from '../../security/passwords.js';
import { createSession, destroySession, hashToken } from '../../security/sessions.js';
import {
  clearAuthCookies,
  clientMeta,
  currentUser,
  isSecureRequest,
  requireCsrf,
  requireUser,
  roleAtLeast,
  setAuthCookies,
  toPublicUser,
} from '../auth.js';
import type { AppContext } from '../context.js';
import { ApiError, parseBody, refused, tooManyRequests, unauthenticated } from '../errors.js';
import { SESSION_COOKIE } from '../../security/sessions.js';

/** Verified against even when the address is unknown, so timing gives nothing away. */
let placeholderHash: string | null = null;
async function placeholder(): Promise<string> {
  placeholderHash ??= await hashPassword('hearth-placeholder-not-a-real-account');
  return placeholderHash;
}

export function registerAuthRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.post('/api/v1/auth/login', async (request, reply) => {
    const key = `login:${request.ip}`;
    const decision = ctx.limiter.check(key);
    if (!decision.allowed) {
      reply.header('Retry-After', String(decision.retryAfterSeconds));
      throw tooManyRequests('Too many sign-in attempts. Wait a minute and try again.');
    }

    const body = parseBody(loginRequestSchema, request.body);
    const email = body.email.trim().toLowerCase();
    const found = ctx.db.select().from(users).where(eq(users.email, email)).get();

    const stored = found?.passwordHash ?? (await placeholder());
    const matches = await verifyPassword(stored, body.password);
    if (!found || !matches || found.disabled === 1) {
      ctx.limiter.recordFailure(key);
      request.log.warn({ email, ip: request.ip }, 'sign-in failed');
      throw new ApiError(401, 'UNAUTHENTICATED', 'That email address and password do not match.');
    }

    ctx.limiter.reset(key);
    request.log.info({ userId: found.id, ip: request.ip }, 'sign-in succeeded');
    const now = Date.now();
    ctx.db.update(users).set({ lastLoginAt: now }).where(eq(users.id, found.id)).run();

    const session = createSession(ctx.db, found.id, { ...clientMeta(request), now });
    setAuthCookies(reply, isSecureRequest(request, request.protocol), session);

    const user: User = {
      id: found.id,
      email: found.email,
      name: found.name,
      role: found.role as Role,
    };
    return { user: toPublicUser(user) };
  });

  app.patch('/api/v1/auth/password', async (request) => {
    const user = requireUser(ctx.db, request);
    requireCsrf(request);
    const body = parseBody(changePasswordRequestSchema, request.body);
    const row = ctx.db.select().from(users).where(eq(users.id, user.id)).get();
    if (!row) throw unauthenticated();
    if (!(await verifyPassword(row.passwordHash, body.currentPassword))) {
      throw refused('WRONG_PASSWORD', 'The current password is not right.');
    }
    try {
      assertPasswordAcceptable(body.newPassword);
    } catch (error) {
      if (error instanceof WeakPasswordError) throw refused('WEAK_PASSWORD', error.message);
      throw error;
    }
    ctx.db
      .update(users)
      .set({ passwordHash: await hashPassword(body.newPassword) })
      .where(eq(users.id, user.id))
      .run();
    // Every other session is signed out; this one keeps working.
    const token = request.cookies[SESSION_COOKIE];
    ctx.db
      .delete(sessions)
      .where(and(eq(sessions.userId, user.id), ne(sessions.tokenHash, hashToken(token ?? ''))))
      .run();
    return { ok: true };
  });

  app.post('/api/v1/auth/logout', async (request, reply) => {
    const token = request.cookies[SESSION_COOKIE];
    if (token) {
      if (currentUser(ctx.db, request)) requireCsrf(request);
      destroySession(ctx.db, token);
    }
    clearAuthCookies(reply);
    reply.code(204);
    return null;
  });

  app.get('/api/v1/auth/me', (request) => {
    const user = requireUser(ctx.db, request);
    return {
      user: toPublicUser(user),
      permissions: {
        canOperate: roleAtLeast(user.role, 'operator'),
        canAdmin: roleAtLeast(user.role, 'admin'),
      },
    };
  });
}
