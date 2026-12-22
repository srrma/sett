import { z } from 'zod';

/**
 * The operations half of Hearth: uptime monitors, alert rules over metrics,
 * notification channels and image update checks. Same rule as the rest of the
 * wire: this file is the contract, the routes and the page follow it.
 */

export const monitorKindSchema = z.enum(['http', 'tcp', 'ping', 'docker']);
export const monitorStatusSchema = z.enum(['up', 'down', 'unknown']);
export const alertLevelSchema = z.enum(['info', 'warning', 'critical']);
export const alertMetricSchema = z.enum([
  'cpu_pct',
  'mem_pct',
  'swap_pct',
  'disk_pct',
  'temp_c',
  'offline',
]);
export const notificationKindSchema = z.enum([
  'ntfy',
  'discord',
  'slack',
  'smtp',
  'webhook',
  'apprise',
  'telegram',
]);

export const monitorSchema = z.object({
  id: z.string(),
  hostId: z.string(),
  name: z.string(),
  kind: monitorKindSchema,
  target: z.string(),
  intervalS: z.number().int(),
  retries: z.number().int(),
  timeoutMs: z.number().int(),
  enabled: z.boolean(),
  status: monitorStatusSchema,
  latencyMs: z.number().int().nullable(),
  lastCheckedAt: z.number().int().nullable(),
  lastError: z.string().nullable(),
  createdAt: z.number().int(),
});

export const createMonitorRequestSchema = z.object({
  name: z.string().trim().min(1).max(80),
  kind: monitorKindSchema,
  target: z.string().trim().min(1).max(2000),
  intervalS: z.number().int().min(15).max(3600).optional(),
  retries: z.number().int().min(1).max(10).optional(),
  timeoutMs: z.number().int().min(500).max(60_000).optional(),
});

export const updateMonitorRequestSchema = createMonitorRequestSchema
  .partial()
  .extend({ enabled: z.boolean().optional() });

export const monitorEventSchema = z.object({
  id: z.string(),
  monitorId: z.string(),
  ts: z.number().int(),
  status: monitorStatusSchema,
  latencyMs: z.number().int().nullable(),
  message: z.string().nullable(),
});

export const alertRuleSchema = z.object({
  id: z.string(),
  metric: alertMetricSchema,
  comparison: z.enum(['gt', 'lt']),
  threshold: z.number(),
  forS: z.number().int(),
  level: alertLevelSchema,
  enabled: z.boolean(),
  builtin: z.boolean(),
});

export const alertRuleRequestSchema = z.object({
  metric: alertMetricSchema,
  comparison: z.enum(['gt', 'lt']).optional(),
  threshold: z.number(),
  forS: z.number().int().min(0).max(86_400).optional(),
  level: alertLevelSchema.optional(),
  enabled: z.boolean().optional(),
});

export const activeAlertSchema = z.object({
  ruleId: z.string(),
  hostId: z.string(),
  metric: alertMetricSchema,
  threshold: z.number(),
  level: alertLevelSchema,
  status: z.enum(['pending', 'firing']),
  since: z.number().int(),
  value: z.number().nullable(),
});

/** A channel as the page sees it: secrets are dots, never the stored value. */
export const notificationSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: notificationKindSchema,
  enabled: z.boolean(),
  config: z.record(z.string(), z.string()),
  createdAt: z.number().int(),
});

export const notificationConfigSchema = z.record(z.string().max(60), z.string().max(4000));

export const createNotificationRequestSchema = z.object({
  name: z.string().trim().min(1).max(80),
  kind: notificationKindSchema,
  config: notificationConfigSchema,
  enabled: z.boolean().optional(),
});

export const updateNotificationRequestSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  config: notificationConfigSchema.optional(),
  enabled: z.boolean().optional(),
});

export const notificationDeliverySchema = z.object({
  providerId: z.string(),
  providerName: z.string(),
  ok: z.boolean(),
  attempts: z.number().int(),
  error: z.string().nullable(),
});

export const imageCheckSchema = z.object({
  stackId: z.string(),
  service: z.string(),
  image: z.string(),
  updateAvailable: z.boolean(),
  pinned: z.boolean(),
  note: z.string().nullable(),
  checkedAt: z.number().int(),
});

export const imageCheckResponseSchema = z.object({
  images: z.array(imageCheckSchema),
});

export const rollbackSchema = z.object({
  id: z.string(),
  stackId: z.string(),
  service: z.string(),
  image: z.string(),
  previousImageId: z.string(),
  createdAt: z.number().int(),
  expiresAt: z.number().int(),
});

export const eventEntrySchema = z.object({
  id: z.string(),
  ts: z.number().int(),
  action: z.string(),
  target: z.string().nullable(),
  detail: z.record(z.string(), z.unknown()).nullable(),
  ip: z.string().nullable(),
});

export const eventsResponseSchema = z.object({
  events: z.array(eventEntrySchema),
  next: z.number().int().nullable(),
});

/** The shape every provider sends, so five adapters share one template. */
export const notificationMessageSchema = z.object({
  level: alertLevelSchema,
  title: z.string(),
  body: z.string(),
  link: z.string().optional(),
});

export type MonitorKind = z.infer<typeof monitorKindSchema>;
export type MonitorStatus = z.infer<typeof monitorStatusSchema>;
export type Monitor = z.infer<typeof monitorSchema>;
export type CreateMonitorRequest = z.infer<typeof createMonitorRequestSchema>;
export type UpdateMonitorRequest = z.infer<typeof updateMonitorRequestSchema>;
export type MonitorEvent = z.infer<typeof monitorEventSchema>;
export type AlertRule = z.infer<typeof alertRuleSchema>;
export type AlertRuleRequest = z.infer<typeof alertRuleRequestSchema>;
export type ActiveAlert = z.infer<typeof activeAlertSchema>;
export type Notification = z.infer<typeof notificationSchema>;
export type CreateNotificationRequest = z.infer<typeof createNotificationRequestSchema>;
export type UpdateNotificationRequest = z.infer<typeof updateNotificationRequestSchema>;
export type NotificationDelivery = z.infer<typeof notificationDeliverySchema>;
export type ImageCheck = z.infer<typeof imageCheckSchema>;
export type Rollback = z.infer<typeof rollbackSchema>;
export type EventEntry = z.infer<typeof eventEntrySchema>;
export type NotificationMessage = z.infer<typeof notificationMessageSchema>;

export type AlertLevel = z.infer<typeof alertLevelSchema>;
export type AlertMetric = z.infer<typeof alertMetricSchema>;
export type NotificationKind = z.infer<typeof notificationKindSchema>;
