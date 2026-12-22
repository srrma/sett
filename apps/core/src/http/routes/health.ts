import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';

import { AGENT_PROTOCOL, VERSION, type Health } from '@hearth/shared';

import { LOCAL_HOST_ID } from '../../services/host-service.js';
import type { AppContext } from '../context.js';

export function registerHealthRoutes(app: FastifyInstance, ctx: AppContext): void {
  // This route asks for no sign-in, so anyone who can reach the port can call
  // it; Docker is asked at most every two seconds however often that happens.
  let dockerAnswer: { at: number; value: Health['checks']['docker'] } | null = null;
  async function dockerCheck(): Promise<Health['checks']['docker']> {
    if (dockerAnswer && Date.now() - dockerAnswer.at < 2_000) return dockerAnswer.value;
    const value = await withTimeout(ctx.agent.dockerPing(), 1500).then(
      (result) => (result.ok ? 'ok' : 'error') as Health['checks']['docker'],
      () => 'error' as Health['checks']['docker'],
    );
    dockerAnswer = { at: Date.now(), value };
    return value;
  }

  app.get('/api/v1/health', async (): Promise<Health> => {
    let db: 'ok' | 'error' = 'ok';
    try {
      ctx.db.get(sql`SELECT 1`);
    } catch {
      db = 'error';
    }

    const docker = await dockerCheck();

    const agents: Health['checks']['agents'] = ctx.metrics.latest(LOCAL_HOST_ID)
      ? 'ok'
      : 'degraded';

    return {
      status: db === 'ok' && agents === 'ok' ? 'ok' : 'degraded',
      version: ctx.version,
      checks: { db, docker, agents },
    };
  });

  app.get('/api/v1/version', () => ({
    core: VERSION,
    agentProtocol: AGENT_PROTOCOL,
    web: VERSION,
  }));
}

/** A health check may not hang because a socket accepted the connection. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
