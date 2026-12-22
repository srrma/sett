import type { FastifyReply, FastifyRequest } from 'fastify';

import type { Role, User } from '@hearth/shared';

import type { AppDatabase } from '../db/index.js';
import {
  CSRF_COOKIE,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  resolveSession,
  type CreatedSession,
  type SessionUser,
} from '../security/sessions.js';
import { forbidden, unauthenticated } from './errors.js';

export type MinimalRequest = {
  cookies: Record<string, string | undefined>;
  headers: Record<string, string | string[] | undefined>;
};

const RANK: Record<Role, number> = { viewer: 1, operator: 2, admin: 3 };

export function roleAtLeast(role: Role, required: Role): boolean {
  return RANK[role] >= RANK[required];
}

export function currentUser(db: AppDatabase, request: MinimalRequest): SessionUser | null {
  const token = request.cookies[SESSION_COOKIE];
  if (!token) return null;
  return resolveSession(db, token, Date.now());
}

export function requireUser(
  db: AppDatabase,
  request: MinimalRequest,
  required?: Role,
): SessionUser {
  const user = currentUser(db, request);
  if (!user) throw unauthenticated();
  if (required && !roleAtLeast(user.role, required)) throw forbidden();
  return user;
}

/**
 * Double submit: the readable cookie must be present and the header set, so a
 * page on another origin cannot drive a change with the session cookie alone.
 */
export function requireCsrf(request: MinimalRequest): void {
  // A browser sends this on every request; a page on another site says
  // cross-site, so it is refused even if something else went wrong.
  const site = request.headers['sec-fetch-site'];
  if (typeof site === 'string' && site !== 'same-origin' && site !== 'none') {
    throw forbidden('Refresh the page and try again.');
  }
  if (!request.cookies[CSRF_COOKIE] || request.headers['x-hearth-csrf'] !== '1') {
    throw forbidden('Refresh the page and try again.');
  }
}

export function isSecureRequest(request: MinimalRequest, protocol: string): boolean {
  const forwarded = request.headers['x-forwarded-proto'];
  const value = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  return (value ?? protocol) === 'https';
}

export function setAuthCookies(
  reply: FastifyReply,
  secure: boolean,
  session: CreatedSession,
): void {
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  reply.setCookie(SESSION_COOKIE, session.token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure,
    maxAge,
  });
  reply.setCookie(CSRF_COOKIE, session.csrf, {
    path: '/',
    httpOnly: false,
    sameSite: 'lax',
    secure,
    maxAge,
  });
}

export function clearAuthCookies(reply: FastifyReply): void {
  reply.clearCookie(SESSION_COOKIE, { path: '/' });
  reply.clearCookie(CSRF_COOKIE, { path: '/' });
}

export function toPublicUser(user: Pick<SessionUser, 'id' | 'email' | 'name' | 'role'>): User {
  return { id: user.id, email: user.email, name: user.name, role: user.role };
}

export function clientMeta(request: FastifyRequest): { ip?: string; userAgent?: string } {
  const userAgent = request.headers['user-agent'];
  return { ip: request.ip, userAgent: typeof userAgent === 'string' ? userAgent : undefined };
}
