import { eq } from 'drizzle-orm';

import type { AppDatabase } from '../db/index.js';
import { settings } from '../db/schema.js';

export function getSetting(db: AppDatabase, key: string): string | null {
  return db.select().from(settings).where(eq(settings.key, key)).get()?.value ?? null;
}

export function setSetting(db: AppDatabase, key: string, value: string): void {
  db.insert(settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: settings.key, set: { value } })
    .run();
}

export function getSettingNumber(db: AppDatabase, key: string): number | null {
  const stored = getSetting(db, key);
  if (stored === null) return null;
  const value = Number(stored);
  return Number.isFinite(value) ? value : null;
}
