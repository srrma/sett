import { and, eq, lt } from 'drizzle-orm';

import type { ImageCheck, Rollback } from '@hearth/shared';

import type { AppDatabase } from '../db/index.js';
import { apps, imageChecks, imageRollbacks, stacks } from '../db/schema.js';
import { newId } from '../ids.js';
import { registryDigest, type DigestResult } from './registry-digest.js';
import type { AgentClient } from '../transport/types.js';

export type UpdateService = {
  checks(): ImageCheck[];
  summary(): { count: number; images: ImageCheck[] };
  checkStack(stackId: string): Promise<ImageCheck[]>;
  checkAll(): Promise<void>;
  rollbacks(stackId: string): Rollback[];
  /** Record what a stack was running before an update, for 24 h. */
  rememberRollback(stackId: string, now?: number): void;
  start(intervalMs?: number): { stop(): void };
};

/** `repo@sha256:abc` and `sha256:abc` are the same image. */
export function normalizeDigest(value: string | null | undefined): string | null {
  if (!value) return null;
  const at = value.indexOf('@');
  const digest = at >= 0 ? value.slice(at + 1) : value;
  return /^sha256:[a-f0-9]{64}$/i.test(digest) ? digest.toLowerCase() : null;
}

function toWire(row: typeof imageChecks.$inferSelect): ImageCheck {
  return {
    stackId: row.stackId,
    service: row.service,
    image: row.image,
    updateAvailable: row.updateAvailable === 1,
    pinned: row.pinned === 1,
    note: row.note,
    checkedAt: row.checkedAt,
  };
}

function toRollback(row: typeof imageRollbacks.$inferSelect): Rollback {
  return {
    id: row.id,
    stackId: row.stackId,
    service: row.service,
    image: row.image,
    previousImageId: row.previousImageId,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  };
}

export function createUpdateService(options: {
  db: AppDatabase;
  /** Used to read a local image's digest when the app row has none. */
  agent?: AgentClient;
  now?: () => number;
  /** Tests answer without the internet. */
  resolveDigest?: (image: string) => Promise<DigestResult>;
  onError?: (error: unknown) => void;
}): UpdateService {
  const { db } = options;
  const now = options.now ?? Date.now;
  const resolve = options.resolveDigest ?? ((image: string) => registryDigest(image));

  function serviceName(row: typeof apps.$inferSelect): string {
    try {
      const labels = JSON.parse(row.labelsJson ?? '{}') as Record<string, string>;
      return labels['com.docker.compose.service'] ?? row.name;
    } catch {
      return row.name;
    }
  }

  async function checkStack(stackId: string): Promise<ImageCheck[]> {
    const rows = db.select().from(apps).where(eq(apps.stackId, stackId)).all();
    const at = now();
    for (const row of rows) {
      const service = serviceName(row);
      const local =
        normalizeDigest(row.imageDigest) ??
        normalizeDigest(await options.agent?.imageDigest(row.image).catch(() => null));
      const remote = await resolve(row.image);
      const pinned = remote.note === 'This app is pinned to an exact version.';
      const updateAvailable =
        !pinned && local !== null && remote.digest !== null && local !== remote.digest;
      const note =
        remote.note ??
        (local === null
          ? 'Hearth has no local digest for this image yet.'
          : updateAvailable
            ? 'A newer version is on the registry.'
            : null);
      db.insert(imageChecks)
        .values({
          stackId,
          service,
          image: row.image,
          localDigest: local,
          remoteDigest: remote.digest,
          updateAvailable: updateAvailable ? 1 : 0,
          pinned: pinned ? 1 : 0,
          note,
          checkedAt: at,
        })
        .onConflictDoUpdate({
          target: [imageChecks.stackId, imageChecks.service],
          set: {
            image: row.image,
            localDigest: local,
            remoteDigest: remote.digest,
            updateAvailable: updateAvailable ? 1 : 0,
            pinned: pinned ? 1 : 0,
            note,
            checkedAt: at,
          },
        })
        .run();
    }
    // A service that no longer exists must not keep its old badge.
    const seen = new Set(rows.map(serviceName));
    for (const check of db
      .select()
      .from(imageChecks)
      .where(eq(imageChecks.stackId, stackId))
      .all()) {
      if (!seen.has(check.service)) {
        db.delete(imageChecks)
          .where(and(eq(imageChecks.stackId, stackId), eq(imageChecks.service, check.service)))
          .run();
      }
    }
    return db.select().from(imageChecks).where(eq(imageChecks.stackId, stackId)).all().map(toWire);
  }

  const service: UpdateService = {
    checks() {
      return db.select().from(imageChecks).all().map(toWire);
    },

    summary() {
      const images = db
        .select()
        .from(imageChecks)
        .where(eq(imageChecks.updateAvailable, 1))
        .all()
        .map(toWire);
      return { count: images.length, images };
    },

    checkStack,

    async checkAll() {
      for (const stack of db.select().from(stacks).all()) {
        try {
          await checkStack(stack.id);
        } catch (error) {
          options.onError?.(error);
        }
      }
    },

    rollbacks(stackId) {
      const at = now();
      db.delete(imageRollbacks).where(lt(imageRollbacks.expiresAt, at)).run();
      return db
        .select()
        .from(imageRollbacks)
        .where(eq(imageRollbacks.stackId, stackId))
        .all()
        .map(toRollback);
    },

    rememberRollback(stackId, at = now()) {
      const rows = db.select().from(apps).where(eq(apps.stackId, stackId)).all();
      for (const row of rows) {
        const digest = normalizeDigest(row.imageDigest);
        if (!digest) continue;
        const service = serviceName(row);
        db.delete(imageRollbacks)
          .where(and(eq(imageRollbacks.stackId, stackId), eq(imageRollbacks.service, service)))
          .run();
        db.insert(imageRollbacks)
          .values({
            id: newId(),
            stackId,
            service,
            image: row.image,
            previousImageId: digest,
            createdAt: at,
            expiresAt: at + 24 * 60 * 60 * 1000,
          })
          .run();
      }
    },

    start(intervalMs = 6 * 60 * 60 * 1000) {
      // One check shortly after boot fills the dashboard strip; then every
      // six hours. Never a pull, never an update: checking is read-only.
      const first = setTimeout(() => {
        void service.checkAll().catch(() => undefined);
      }, 10_000);
      first.unref?.();
      const timer = setInterval(() => {
        void service.checkAll().catch(() => undefined);
      }, intervalMs);
      timer.unref?.();
      return {
        stop: () => {
          clearTimeout(first);
          clearInterval(timer);
        },
      };
    },
  };
  return service;
}
