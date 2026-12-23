import { z } from 'zod';

import { metricSampleSchema } from './metrics.js';

/**
 * REST response bodies. Same rule as the other schemas: the browser validates
 * what it received, core validates what it sends in tests, and neither side
 * invents a field on its own.
 */
export const hostKindSchema = z.enum(['local', 'agent']);
export const hostStatusSchema = z.enum(['online', 'offline', 'degraded', 'unknown']);
export const roleSchema = z.enum(['admin', 'operator', 'viewer']);
export const metricRangeSchema = z.enum(['1h', '24h', '7d', '30d']);
/** The closed sets Docker reports, as stored in `apps.state` and `apps.health`. */
export const appStateSchema = z.enum([
  'running',
  'exited',
  'paused',
  'created',
  'restarting',
  'dead',
]);
export const appHealthSchema = z.enum(['healthy', 'unhealthy', 'starting', 'none']);

export const hostMetricsSummarySchema = z.object({
  cpuPct: z.number().min(0).max(100).nullable(),
  memUsed: z.number().nonnegative().nullable(),
  memTotal: z.number().nonnegative().nullable(),
  memPct: z.number().min(0).max(100).nullable(),
  diskPct: z.number().min(0).max(100).nullable(),
  uptimeSec: z.number().nonnegative().nullable(),
  unavailable: z.array(z.string()),
});

export const hostSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: hostKindSchema,
  status: hostStatusSchema,
  lastSeenAt: z.number().int().nullable(),
  metrics: hostMetricsSummarySchema.nullable(),
});

export const hostDetailSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: hostKindSchema,
  status: hostStatusSchema,
  osName: z.string().nullable(),
  osVersion: z.string().nullable(),
  kernel: z.string().nullable(),
  arch: z.string().nullable(),
  cpuModel: z.string().nullable(),
  cpuCores: z.number().int().positive().nullable(),
  memTotal: z.number().nonnegative().nullable(),
  dockerVersion: z.string().nullable(),
  composeVersion: z.string().nullable(),
  labels: z.record(z.string(), z.string()),
  maintenance: z.boolean(),
  lastSeenAt: z.number().int().nullable(),
});

export const diskPointSchema = z.object({
  mount: z.string(),
  total: z.number().nonnegative(),
  used: z.number().nonnegative(),
  pct: z.number().min(0).max(100),
});

export const metricPointSchema = z.object({
  ts: z.number().int().nonnegative(),
  cpuPct: z.number().nullable(),
  memUsed: z.number().nullable(),
  memTotal: z.number().nullable(),
  memPct: z.number().nullable(),
  swapUsed: z.number().nullable(),
  swapTotal: z.number().nullable(),
  netRxBps: z.number().nullable(),
  netTxBps: z.number().nullable(),
  uptimeSec: z.number().nullable(),
  tempC: z.number().nullable(),
  disk: z.array(diskPointSchema),
});

export const metricSeriesSchema = z.object({
  range: metricRangeSchema,
  step: z.number().int().positive(),
  points: z.array(metricPointSchema),
});

export const hostNowSchema = z.object({
  hostId: z.string(),
  status: hostStatusSchema,
  lastSeenAt: z.number().int().nullable(),
  stale: z.boolean(),
  sample: metricSampleSchema.nullable(),
});

export const setupStatusSchema = z.object({
  needsAdmin: z.boolean(),
  version: z.string(),
});

export const changePasswordRequestSchema = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: z.string().min(10).max(200),
});

export const loginRequestSchema = z.object({
  email: z
    .string()
    .min(3)
    .max(200)
    .regex(/^[^\s@]+@[^\s@]+$/, 'Enter an email address'),
  password: z.string().min(1).max(200),
});

export const setupAdminRequestSchema = z.object({
  email: z
    .string()
    .min(3)
    .max(200)
    .regex(/^[^\s@]+@[^\s@]+$/, 'Enter an email address'),
  name: z.string().min(1).max(100),
  password: z.string().min(10).max(200),
});

export const userSchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string(),
  role: roleSchema,
});

export const permissionsSchema = z.object({
  canOperate: z.boolean(),
  canAdmin: z.boolean(),
});

export const authMeSchema = z.object({
  user: userSchema,
  permissions: permissionsSchema,
});

export const authResultSchema = z.object({ user: userSchema });

export const healthSchema = z.object({
  status: z.enum(['ok', 'degraded']),
  version: z.string(),
  checks: z.object({
    db: z.enum(['ok', 'error']),
    docker: z.enum(['ok', 'error', 'unknown']),
    agents: z.enum(['ok', 'degraded', 'unknown']),
  }),
});

export const versionResponseSchema = z.object({
  core: z.string(),
  agentProtocol: z.number().int(),
  web: z.string(),
});

export const appPortSchema = z.object({
  privatePort: z.number().int().nonnegative(),
  publicPort: z.number().int().nonnegative().nullable(),
  type: z.string().min(1),
});

export const appLimitsSchema = z.object({
  nanoCpus: z.number().nonnegative().nullable(),
  memory: z.number().nonnegative().nullable(),
  memorySwap: z.number().nonnegative().nullable(),
  pidsLimit: z.number().int().nullable(),
});

export const appStatsNowSchema = z.object({
  ts: z.number().int().nonnegative(),
  cpuPct: z.number().nonnegative(),
  memUsed: z.number().nonnegative(),
  memLimit: z.number().nonnegative().nullable(),
  netRxBps: z.number().nonnegative(),
  netTxBps: z.number().nonnegative(),
  blkReadBps: z.number().nonnegative(),
  blkWriteBps: z.number().nonnegative(),
});

export const appStatsSummarySchema = appStatsNowSchema.omit({ ts: true }).pick({
  cpuPct: true,
  memUsed: true,
  memLimit: true,
});

export const appSummarySchema = z.object({
  id: z.string(),
  hostId: z.string(),
  name: z.string(),
  displayName: z.string().nullable(),
  image: z.string(),
  imageDigest: z.string().nullable(),
  state: appStateSchema,
  health: appHealthSchema,
  exitCode: z.number().int().nullable(),
  ports: z.array(appPortSchema),
  stackId: z.string().nullable(),
  stackName: z.string().nullable(),
  stackManaged: z.boolean().nullable(),
  /** The Compose service this container runs, when it came from one. */
  composeService: z.string().nullable(),
  limits: appLimitsSchema,
  createdAt: z.number().int().nonnegative().nullable(),
  startedAt: z.number().int().nonnegative().nullable(),
  updatedAt: z.number().int().nonnegative(),
  stats: appStatsSummarySchema.nullable().optional(),
});

export const appEnvSchema = z.object({
  key: z.string(),
  value: z.string(),
  redacted: z.boolean(),
});

export const appMountSchema = z.object({
  type: z.string(),
  source: z.string(),
  destination: z.string(),
  readOnly: z.boolean(),
});

export const appDetailSchema = appSummarySchema.extend({
  env: z.array(appEnvSchema),
  mounts: z.array(appMountSchema),
});

export const pairingRequestSchema = z.object({
  ttlSeconds: z.number().int().min(60).max(3600).optional(),
  name: z.string().trim().min(1).max(100).optional(),
});

export const pairingResponseSchema = z.object({
  token: z.string().min(1),
  installCommand: z.string().min(1),
  expiresAt: z.number().int().nonnegative(),
});

export const updateHostRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    labels: z
      .record(
        z
          .string()
          .regex(/^[A-Za-z0-9_.-]{1,40}$/, 'Use letters, numbers, dots, dashes or underscores'),
        z.string().max(200),
      )
      .optional(),
  })
  .refine((value) => value.name !== undefined || value.labels !== undefined, {
    message: 'Send a name, labels, or both.',
  });

export const appActionRequestSchema = z.object({
  timeoutSeconds: z.number().int().min(1).max(300).optional(),
});

export const appActionResponseSchema = z.object({
  id: z.string(),
  state: appStateSchema,
  health: appHealthSchema,
});

export const appLogLineSchema = z.object({
  stream: z.enum(['stdout', 'stderr']),
  text: z.string(),
});

export const appLogsSchema = z.object({
  lines: z.array(appLogLineSchema),
});

export const appStatsPointSchema = z.object({
  ts: z.number().int().nonnegative(),
  cpuPctAvg: z.number().nonnegative(),
  cpuPctMax: z.number().nonnegative(),
  memUsedAvg: z.number().nonnegative(),
  memUsedMax: z.number().nonnegative(),
});

export const appStatsSchema = z.object({
  range: metricRangeSchema,
  step: z.number().int().positive(),
  current: appStatsNowSchema.nullable(),
  points: z.array(appStatsPointSchema),
});

export const stackSourceSchema = z.enum(['sett', 'imported', 'template']);

export const stackServiceSchema = z.object({
  name: z.string(),
  appId: z.string().nullable(),
  state: appStateSchema.nullable(),
  image: z.string().nullable(),
});

export const stackSummarySchema = z.object({
  id: z.string(),
  hostId: z.string(),
  name: z.string(),
  path: z.string(),
  composeFile: z.string(),
  source: stackSourceSchema,
  managed: z.boolean(),
  /** False for an imported stack until it is adopted; the editor is read-only. */
  editable: z.boolean(),
  services: z.array(stackServiceSchema),
  running: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const stackDetailSchema = stackSummarySchema.extend({
  compose: z.string(),
  /** `.env` text with values masked as dots; null when there is no env file. */
  env: z.string().nullable(),
});

export const stackNameSchema = z
  .string()
  .min(1)
  .max(63)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, 'Use lowercase letters, numbers, dashes or underscores.');

export const createStackRequestSchema = z.object({
  name: stackNameSchema,
  compose: z
    .string()
    .min(1)
    .max(512 * 1024),
  env: z
    .string()
    .max(128 * 1024)
    .optional(),
  start: z.boolean().optional(),
});

export const updateStackRequestSchema = z
  .object({
    compose: z
      .string()
      .min(1)
      .max(512 * 1024)
      .optional(),
    env: z
      .string()
      .max(128 * 1024)
      .optional(),
  })
  .refine((value) => value.compose !== undefined || value.env !== undefined, {
    message: 'Send a compose file, an env file, or both.',
  });

export const stackConfirmRequestSchema = z.object({
  confirm: z.literal(true),
});

export const stackDeleteRequestSchema = z.object({
  confirm: z.literal(true),
  deleteFiles: z.boolean(),
  eraseFiles: z.boolean().optional(),
});

export const stackActionResponseSchema = z.object({
  jobId: z.string(),
});

export const createStackResponseSchema = z.object({
  stack: stackDetailSchema,
  jobId: z.string().nullable(),
});

export const stackLogLineSchema = z.object({
  service: z.string(),
  stream: z.enum(['stdout', 'stderr']),
  text: z.string(),
});

export const stackLogsSchema = z.object({
  lines: z.array(stackLogLineSchema),
});

export const jobStateSchema = z.enum(['running', 'done', 'failed']);

export const jobSchema = z.object({
  id: z.string(),
  kind: z.string(),
  state: jobStateSchema,
  progress: z.number().min(0).max(1),
  log: z.array(z.string()),
  result: z.record(z.string(), z.unknown()).nullable(),
  error: z.string().nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export type HostKind = z.infer<typeof hostKindSchema>;
export type HostStatus = z.infer<typeof hostStatusSchema>;
export type Role = z.infer<typeof roleSchema>;
export type AppState = z.infer<typeof appStateSchema>;
export type AppHealth = z.infer<typeof appHealthSchema>;
export type MetricRange = z.infer<typeof metricRangeSchema>;
export type HostMetricsSummary = z.infer<typeof hostMetricsSummarySchema>;
export type HostSummary = z.infer<typeof hostSummarySchema>;
export type HostDetail = z.infer<typeof hostDetailSchema>;
export type DiskPoint = z.infer<typeof diskPointSchema>;
export type MetricPoint = z.infer<typeof metricPointSchema>;
export type MetricSeries = z.infer<typeof metricSeriesSchema>;
export type HostNow = z.infer<typeof hostNowSchema>;
export type PairingRequest = z.infer<typeof pairingRequestSchema>;
export type PairingResponse = z.infer<typeof pairingResponseSchema>;
export type UpdateHostRequest = z.infer<typeof updateHostRequestSchema>;
export type SetupStatus = z.infer<typeof setupStatusSchema>;
export type ChangePasswordRequest = z.infer<typeof changePasswordRequestSchema>;
export type LoginRequest = z.infer<typeof loginRequestSchema>;
export type SetupAdminRequest = z.infer<typeof setupAdminRequestSchema>;
export type User = z.infer<typeof userSchema>;
export type Permissions = z.infer<typeof permissionsSchema>;
export type AuthMe = z.infer<typeof authMeSchema>;
export type Health = z.infer<typeof healthSchema>;
export type VersionResponse = z.infer<typeof versionResponseSchema>;
export type AppPort = z.infer<typeof appPortSchema>;
export type AppLimits = z.infer<typeof appLimitsSchema>;
export type AppStatsNow = z.infer<typeof appStatsNowSchema>;
export type AppSummary = z.infer<typeof appSummarySchema>;
export type AppDetail = z.infer<typeof appDetailSchema>;
export type AppActionResponse = z.infer<typeof appActionResponseSchema>;
export type AppLogLine = z.infer<typeof appLogLineSchema>;
export type AppLogs = z.infer<typeof appLogsSchema>;
export type AppStats = z.infer<typeof appStatsSchema>;
export type StackSource = z.infer<typeof stackSourceSchema>;
export type StackService = z.infer<typeof stackServiceSchema>;
export type StackSummary = z.infer<typeof stackSummarySchema>;
export type StackDetail = z.infer<typeof stackDetailSchema>;
export type CreateStackRequest = z.infer<typeof createStackRequestSchema>;
export type UpdateStackRequest = z.infer<typeof updateStackRequestSchema>;
export type CreateStackResponse = z.infer<typeof createStackResponseSchema>;
export type StackActionResponse = z.infer<typeof stackActionResponseSchema>;
export type StackLogLine = z.infer<typeof stackLogLineSchema>;
export type StackLogs = z.infer<typeof stackLogsSchema>;
export type JobState = z.infer<typeof jobStateSchema>;
export type Job = z.infer<typeof jobSchema>;

/** One port bound on the host, as `net.ports` reports it. */
export const portUseSchema = z.object({
  port: z.number().int().min(1).max(65535),
  proto: z.enum(['tcp', 'udp']),
});
export type PortUse = z.infer<typeof portUseSchema>;
