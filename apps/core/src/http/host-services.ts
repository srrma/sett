import { eq } from 'drizzle-orm';

import type { HostServices } from '../transport/registry.js';
import { getHost, type HostRow } from '../services/host-service.js';
import { stacks as stacksTable } from '../db/schema.js';
import type { AppDatabase } from '../db/index.js';
import type { AppContext } from './context.js';
import { ApiError, notFound } from './errors.js';

export function requireHostRow(ctx: AppContext, id: string): HostRow {
  const host = getHost(ctx.db, id);
  if (!host) throw notFound('That machine is not one Hearth knows about.');
  return host;
}

export function requireHostServices(ctx: AppContext, id: string): HostServices {
  requireHostRow(ctx, id);
  const services = ctx.registry.get(id);
  if (!services || !services.connected) {
    throw new ApiError(503, 'AGENT_OFFLINE', 'That machine is not connected right now.');
  }
  return services;
}

export function appServices(ctx: AppContext, appId: string): HostServices | null {
  return ctx.registry.forApp(appId);
}

export function hostIdForStack(db: AppDatabase, stackId: string): string | null {
  const row = db
    .select({ hostId: stacksTable.hostId })
    .from(stacksTable)
    .where(eq(stacksTable.id, stackId))
    .get();
  return row?.hostId ?? null;
}

export function stackServices(ctx: AppContext, stackId: string): HostServices['stacks'] {
  const hostId = hostIdForStack(ctx.db, stackId);
  if (!hostId) return null;
  const services = ctx.registry.get(hostId);
  if (!services) return null;
  return services.stacks;
}
