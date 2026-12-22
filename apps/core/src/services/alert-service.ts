import { and, desc, eq } from 'drizzle-orm';

import type { ActiveAlert, AlertRule as WireAlertRule, NotificationMessage } from '@hearth/shared';

import type { AppDatabase } from '../db/index.js';
import { alertRules, alertState, metricSamples } from '../db/schema.js';
import { newId } from '../ids.js';
import { writeAudit } from './audit-service.js';
import { listHosts } from './host-service.js';
import type { NotificationService } from './notification-service.js';
import { getSetting, setSetting } from './settings-service.js';

export type AlertMeta = { userId?: string; ip?: string };

export type AlertService = {
  listRules(): WireAlertRule[];
  createRule(input: AlertRuleInput, meta?: AlertMeta): WireAlertRule;
  updateRule(id: string, input: Partial<AlertRuleInput>, meta?: AlertMeta): WireAlertRule;
  removeRule(id: string, meta?: AlertMeta): void;
  active(): ActiveAlert[];
  evaluate(): Promise<void>;
  start(intervalMs?: number): { stop(): void };
};

export type AlertRuleInput = Omit<WireAlertRule, 'id' | 'builtin'>;

export class AlertRuleNotFound extends Error {
  constructor() {
    super('That alert rule is not here. It may have been removed.');
    this.name = 'AlertRuleNotFound';
  }
}

export const ALERT_LABELS: Record<
  string,
  { label: string; unit: string; read: (row: typeof metricSamples.$inferSelect) => number | null }
> = {
  cpu_pct: { label: 'CPU', unit: '%', read: (row) => row.cpuPct },
  mem_pct: {
    label: 'Memory',
    unit: '%',
    read: (row) =>
      row.memUsed !== null && row.memTotal !== null && row.memTotal > 0
        ? (row.memUsed / row.memTotal) * 100
        : null,
  },
  swap_pct: {
    label: 'Swap',
    unit: '%',
    read: (row) =>
      row.swapUsed !== null && row.swapTotal !== null && row.swapTotal > 0
        ? (row.swapUsed / row.swapTotal) * 100
        : null,
  },
  disk_pct: {
    label: 'Disk',
    unit: '%',
    read: (row) => {
      try {
        const disks = JSON.parse(row.diskJson ?? '[]') as { pct?: number }[];
        const values = disks.map((disk) => disk.pct ?? 0).filter((value) => Number.isFinite(value));
        return values.length > 0 ? Math.max(...values) : null;
      } catch {
        return null;
      }
    },
  },
  temp_c: { label: 'Temperature', unit: ' °C', read: (row) => row.tempC },
  offline: { label: 'Offline', unit: '', read: () => null },
};

/** The rules the spec starts with, seeded once and then owned by the user. */
const DEFAULT_RULES: (AlertRuleInput & { builtin: boolean })[] = [
  {
    metric: 'cpu_pct',
    comparison: 'gt',
    threshold: 90,
    forS: 300,
    level: 'warning',
    enabled: true,
    builtin: true,
  },
  {
    metric: 'mem_pct',
    comparison: 'gt',
    threshold: 92,
    forS: 300,
    level: 'warning',
    enabled: true,
    builtin: true,
  },
  {
    metric: 'swap_pct',
    comparison: 'gt',
    threshold: 50,
    forS: 600,
    level: 'warning',
    enabled: true,
    builtin: true,
  },
  {
    metric: 'disk_pct',
    comparison: 'gt',
    threshold: 90,
    forS: 600,
    level: 'warning',
    enabled: true,
    builtin: true,
  },
  {
    metric: 'temp_c',
    comparison: 'gt',
    threshold: 85,
    forS: 120,
    level: 'critical',
    enabled: true,
    builtin: true,
  },
  {
    metric: 'offline',
    comparison: 'gt',
    threshold: 0,
    forS: 90,
    level: 'critical',
    enabled: true,
    builtin: true,
  },
];

const SEEDED_KEY = 'alert_rules_seeded';
const SAMPLE_WINDOW_MS = 10 * 60 * 1000;

function toWire(row: typeof alertRules.$inferSelect): WireAlertRule {
  return {
    id: row.id,
    metric: row.metric as WireAlertRule['metric'],
    comparison: row.comparison as WireAlertRule['comparison'],
    threshold: row.threshold,
    forS: row.forS,
    level: row.level as WireAlertRule['level'],
    enabled: row.enabled === 1,
    builtin: row.builtin === 1,
  };
}

export function createAlertService(options: {
  db: AppDatabase;
  notifications?: NotificationService;
  now?: () => number;
}): AlertService {
  const { db } = options;
  const now = options.now ?? Date.now;

  function seed(): void {
    if (getSetting(db, SEEDED_KEY) !== null) return;
    for (const rule of DEFAULT_RULES) {
      db.insert(alertRules)
        .values({
          id: newId(),
          metric: rule.metric,
          comparison: rule.comparison,
          threshold: rule.threshold,
          forS: rule.forS,
          level: rule.level,
          enabled: rule.enabled ? 1 : 0,
          builtin: rule.builtin ? 1 : 0,
          createdAt: now(),
        })
        .run();
    }
    setSetting(db, SEEDED_KEY, String(now()));
  }
  seed();

  function ruleOf(id: string) {
    const row = db.select().from(alertRules).where(eq(alertRules.id, id)).get();
    if (!row) throw new AlertRuleNotFound();
    return row;
  }

  function stateOf(ruleId: string, hostId: string) {
    return db
      .select()
      .from(alertState)
      .where(and(eq(alertState.ruleId, ruleId), eq(alertState.hostId, hostId)))
      .get();
  }

  function valueFor(metric: string, hostId: string, hostStatus: string): number | null {
    if (metric === 'offline') return hostStatus === 'offline' ? 1 : 0;
    const read = ALERT_LABELS[metric]?.read;
    if (!read) return null;
    const row = db
      .select()
      .from(metricSamples)
      // A stale sample is not a current reading; the window below decides.
      .where(eq(metricSamples.hostId, hostId))
      .orderBy(desc(metricSamples.ts))
      .limit(1)
      .get();
    if (!row || now() - row.ts > SAMPLE_WINDOW_MS) return null;
    return read(row);
  }

  async function notifyFired(
    rule: typeof alertRules.$inferSelect,
    host: { id: string; name: string },
    value: number,
  ): Promise<void> {
    const info = ALERT_LABELS[rule.metric];
    const message: NotificationMessage = {
      level: rule.level as NotificationMessage['level'],
      title: `${host.name}: ${info?.label ?? rule.metric} is high`,
      body: `${info?.label ?? rule.metric} has been ${rule.comparison === 'gt' ? 'above' : 'below'} ${rule.threshold}${info?.unit ?? ''} for ${Math.round(rule.forS / 60)} minutes (now ${Math.round(value * 10) / 10}${info?.unit ?? ''}).`,
      link: `/machines/${host.id}`,
    };
    await options.notifications?.send(message).catch(() => undefined);
  }

  const service: AlertService = {
    listRules() {
      return db.select().from(alertRules).all().map(toWire);
    },

    createRule(input, meta = {}) {
      const id = newId();
      db.insert(alertRules)
        .values({
          id,
          metric: input.metric,
          comparison: input.comparison ?? 'gt',
          threshold: input.threshold,
          forS: input.forS ?? 300,
          level: input.level ?? 'warning',
          enabled: input.enabled === false ? 0 : 1,
          builtin: 0,
          createdAt: now(),
        })
        .run();
      writeAudit(db, {
        userId: meta.userId,
        action: 'alert-rule.create',
        target: input.metric,
        detail: { ruleId: id, threshold: input.threshold },
        ip: meta.ip,
      });
      return toWire(ruleOf(id));
    },

    updateRule(id, input, meta = {}) {
      const row = ruleOf(id);
      db.update(alertRules)
        .set({
          ...(input.metric !== undefined ? { metric: input.metric } : {}),
          ...(input.comparison !== undefined ? { comparison: input.comparison } : {}),
          ...(input.threshold !== undefined ? { threshold: input.threshold } : {}),
          ...(input.forS !== undefined ? { forS: input.forS } : {}),
          ...(input.level !== undefined ? { level: input.level } : {}),
          ...(input.enabled !== undefined ? { enabled: input.enabled ? 1 : 0 } : {}),
        })
        .where(eq(alertRules.id, id))
        .run();
      writeAudit(db, {
        userId: meta.userId,
        action: 'alert-rule.update',
        target: row.metric,
        detail: { ruleId: id },
        ip: meta.ip,
      });
      return toWire(ruleOf(id));
    },

    removeRule(id, meta = {}) {
      const row = ruleOf(id);
      db.delete(alertRules).where(eq(alertRules.id, id)).run();
      db.delete(alertState).where(eq(alertState.ruleId, id)).run();
      writeAudit(db, {
        userId: meta.userId,
        action: 'alert-rule.remove',
        target: row.metric,
        detail: { ruleId: id },
        ip: meta.ip,
      });
    },

    active() {
      const rules = new Map(
        db
          .select()
          .from(alertRules)
          .all()
          .map((row) => [row.id, row]),
      );
      return db
        .select()
        .from(alertState)
        .all()
        .flatMap((state) => {
          const rule = rules.get(state.ruleId);
          if (!rule || state.status === 'ok') return [];
          return [
            {
              ruleId: state.ruleId,
              hostId: state.hostId,
              metric: rule.metric as ActiveAlert['metric'],
              threshold: rule.threshold,
              level: rule.level as ActiveAlert['level'],
              status: state.status as 'pending' | 'firing',
              since: state.since,
              value: state.lastValue,
            },
          ];
        });
    },

    async evaluate() {
      const rules = db.select().from(alertRules).where(eq(alertRules.enabled, 1)).all();
      if (rules.length === 0) return;
      const hosts = listHosts(db);
      const at = now();
      for (const rule of rules) {
        for (const host of hosts) {
          const value = valueFor(rule.metric, host.id, host.status);
          const state = stateOf(rule.id, host.id);
          if (value === null) {
            // Nothing measured is not "recovered": leave a firing alert alone
            // until a real reading says it is over.
            continue;
          }
          const over = rule.comparison === 'gt' ? value > rule.threshold : value < rule.threshold;
          if (!over) {
            if (state && state.status !== 'ok') {
              db.update(alertState)
                .set({ status: 'ok', since: at, lastValue: value })
                .where(and(eq(alertState.ruleId, rule.id), eq(alertState.hostId, host.id)))
                .run();
              if (state.status === 'firing') {
                const info = ALERT_LABELS[rule.metric];
                const message: NotificationMessage = {
                  level: 'info',
                  title: `${host.name}: ${info?.label ?? rule.metric} is back to normal`,
                  body: `${info?.label ?? rule.metric} is ${Math.round(value * 10) / 10}${info?.unit ?? ''}, under the ${rule.threshold}${info?.unit ?? ''} limit.`,
                  link: `/machines/${host.id}`,
                };
                await options.notifications?.send(message).catch(() => undefined);
              }
            }
            continue;
          }
          if (!state) {
            const firesNow = rule.forS <= 0;
            db.insert(alertState)
              .values({
                ruleId: rule.id,
                hostId: host.id,
                status: firesNow ? 'firing' : 'pending',
                since: at,
                lastValue: value,
                lastNotifiedAt: firesNow ? at : null,
              })
              .run();
            if (firesNow) await notifyFired(rule, host, value);
            continue;
          }
          if (state.status === 'pending') {
            db.update(alertState)
              .set({ lastValue: value })
              .where(and(eq(alertState.ruleId, rule.id), eq(alertState.hostId, host.id)))
              .run();
            if (at - state.since >= rule.forS * 1000) {
              db.update(alertState)
                .set({ status: 'firing', lastNotifiedAt: at, lastValue: value })
                .where(and(eq(alertState.ruleId, rule.id), eq(alertState.hostId, host.id)))
                .run();
              await notifyFired(rule, host, value);
            }
            continue;
          }
          if (state.status === 'firing') {
            db.update(alertState)
              .set({ lastValue: value })
              .where(and(eq(alertState.ruleId, rule.id), eq(alertState.hostId, host.id)))
              .run();
          }
        }
      }
    },

    start(intervalMs = 30_000) {
      const timer = setInterval(() => {
        void service.evaluate().catch(() => undefined);
      }, intervalMs);
      timer.unref?.();
      return { stop: () => clearInterval(timer) };
    },
  };
  return service;
}
