import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

/**
 * The tables the code queries. The SQL in `db/migrations` creates them; a test
 * asserts the two agree, because Drizzle never writes the schema here.
 */
export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  name: text('name').notNull(),
  passwordHash: text('password_hash').notNull(),
  role: text('role').notNull(),
  totpSecret: text('totp_secret'),
  totpEnabled: integer('totp_enabled').notNull().default(0),
  disabled: integer('disabled').notNull().default(0),
  createdAt: integer('created_at').notNull(),
  lastLoginAt: integer('last_login_at'),
});

export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  expiresAt: integer('expires_at').notNull(),
  createdAt: integer('created_at').notNull(),
  ip: text('ip'),
  userAgent: text('user_agent'),
});

export const hosts = sqliteTable('hosts', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  kind: text('kind').notNull(),
  status: text('status').notNull().default('unknown'),
  pairingTokenHash: text('pairing_token_hash'),
  hostTokenHash: text('host_token_hash'),
  agentPublicKey: text('agent_public_key'),
  protocolVersion: text('protocol_version'),
  osName: text('os_name'),
  osVersion: text('os_version'),
  kernel: text('kernel'),
  arch: text('arch'),
  cpuModel: text('cpu_model'),
  cpuCores: integer('cpu_cores'),
  memTotal: integer('mem_total'),
  dockerVersion: text('docker_version'),
  composeVersion: text('compose_version'),
  labels: text('labels').notNull().default('{}'),
  maintenance: integer('maintenance').notNull().default(0),
  lastSeenAt: integer('last_seen_at'),
  createdAt: integer('created_at').notNull(),
});

export const pairingTokens = sqliteTable('pairing_tokens', {
  tokenHash: text('token_hash').primaryKey(),
  name: text('name'),
  expiresAt: integer('expires_at').notNull(),
  createdAt: integer('created_at').notNull(),
  createdBy: text('created_by'),
});

export const metricSamples = sqliteTable(
  'metric_samples',
  {
    hostId: text('host_id').notNull(),
    ts: integer('ts').notNull(),
    cpuPct: real('cpu_pct'),
    load1: real('load1'),
    load5: real('load5'),
    load15: real('load15'),
    memUsed: integer('mem_used'),
    memTotal: integer('mem_total'),
    swapUsed: integer('swap_used'),
    swapTotal: integer('swap_total'),
    netRxBps: integer('net_rx_bps'),
    netTxBps: integer('net_tx_bps'),
    uptimeS: integer('uptime_s'),
    tempC: real('temp_c'),
    diskJson: text('disk_json'),
  },
  (table) => [
    primaryKey({ columns: [table.hostId, table.ts] }),
    index('idx_samples_host_ts').on(table.hostId, table.ts),
  ],
);

export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

export const stacks = sqliteTable(
  'stacks',
  {
    id: text('id').primaryKey(),
    hostId: text('host_id').notNull(),
    name: text('name').notNull(),
    path: text('path').notNull(),
    composeFile: text('compose_file').notNull().default('compose.yaml'),
    envFile: text('env_file'),
    source: text('source').notNull().default('hearth'),
    managed: integer('managed').notNull().default(1),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [uniqueIndex('idx_stacks_host_name').on(table.hostId, table.name)],
);

export const apps = sqliteTable(
  'apps',
  {
    id: text('id').primaryKey(),
    hostId: text('host_id').notNull(),
    stackId: text('stack_id'),
    name: text('name').notNull(),
    displayName: text('display_name'),
    image: text('image').notNull(),
    imageDigest: text('image_digest'),
    state: text('state').notNull(),
    health: text('health'),
    exitCode: integer('exit_code'),
    portsJson: text('ports_json'),
    labelsJson: text('labels_json'),
    limitsJson: text('limits_json'),
    createdAt: integer('created_at'),
    startedAt: integer('started_at'),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [index('idx_apps_host').on(table.hostId), index('idx_apps_stack').on(table.stackId)],
);

export const auditLog = sqliteTable(
  'audit_log',
  {
    id: text('id').primaryKey(),
    ts: integer('ts').notNull(),
    userId: text('user_id'),
    hostId: text('host_id'),
    action: text('action').notNull(),
    target: text('target'),
    detail: text('detail'),
    ip: text('ip'),
  },
  (table) => [index('idx_audit_ts').on(table.ts)],
);

export const games = sqliteTable(
  'games',
  {
    id: text('id').primaryKey(),
    hostId: text('host_id').notNull(),
    stackId: text('stack_id').notNull(),
    appId: text('app_id'),
    templateId: text('template_id').notNull(),
    displayName: text('display_name').notNull(),
    consoleMode: text('console_mode').notNull(),
    rconTransport: text('rcon_transport'),
    rconHost: text('rcon_host'),
    rconPort: integer('rcon_port'),
    rconSecret: text('rcon_secret'),
    dataTarget: text('data_target').notNull(),
    gamePort: integer('game_port'),
    queryPort: integer('query_port'),
    limitsJson: text('limits_json'),
    settings: text('settings').notNull().default('{}'),
    autoBackup: integer('auto_backup').notNull().default(0),
    backupKeep: integer('backup_keep').notNull().default(3),
    backupHour: integer('backup_hour').notNull().default(3),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [index('idx_games_host').on(table.hostId), index('idx_games_stack').on(table.stackId)],
);

export const backups = sqliteTable(
  'backups',
  {
    id: text('id').primaryKey(),
    gameId: text('game_id').notNull(),
    path: text('path').notNull(),
    bytes: integer('bytes').notNull(),
    reason: text('reason').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [index('idx_backups_game').on(table.gameId)],
);

export const monitors = sqliteTable(
  'monitors',
  {
    id: text('id').primaryKey(),
    hostId: text('host_id').notNull(),
    name: text('name').notNull(),
    kind: text('kind').notNull(),
    target: text('target').notNull(),
    intervalS: integer('interval_s').notNull().default(60),
    retries: integer('retries').notNull().default(2),
    timeoutMs: integer('timeout_ms').notNull().default(5000),
    enabled: integer('enabled').notNull().default(1),
    status: text('status').notNull().default('unknown'),
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    consecutiveSuccesses: integer('consecutive_successes').notNull().default(0),
    latencyMs: integer('latency_ms'),
    lastCheckedAt: integer('last_checked_at'),
    lastError: text('last_error'),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [index('idx_monitors_host').on(table.hostId)],
);

export const monitorEvents = sqliteTable(
  'monitor_events',
  {
    id: text('id').primaryKey(),
    monitorId: text('monitor_id').notNull(),
    ts: integer('ts').notNull(),
    status: text('status').notNull(),
    latencyMs: integer('latency_ms'),
    message: text('message'),
  },
  (table) => [index('idx_monitor_events').on(table.monitorId, table.ts)],
);

export const alertRules = sqliteTable('alert_rules', {
  id: text('id').primaryKey(),
  metric: text('metric').notNull(),
  comparison: text('comparison').notNull().default('gt'),
  threshold: real('threshold').notNull(),
  forS: integer('for_s').notNull().default(300),
  level: text('level').notNull().default('warning'),
  enabled: integer('enabled').notNull().default(1),
  builtin: integer('builtin').notNull().default(0),
  createdAt: integer('created_at').notNull(),
});

export const alertState = sqliteTable(
  'alert_state',
  {
    ruleId: text('rule_id').notNull(),
    hostId: text('host_id').notNull(),
    status: text('status').notNull(),
    since: integer('since').notNull(),
    lastValue: real('last_value'),
    lastNotifiedAt: integer('last_notified_at'),
  },
  (table) => [primaryKey({ columns: [table.ruleId, table.hostId] })],
);

export const notifications = sqliteTable('notifications', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  kind: text('kind').notNull(),
  config: text('config').notNull(),
  enabled: integer('enabled').notNull().default(1),
  createdAt: integer('created_at').notNull(),
});

export const imageChecks = sqliteTable(
  'image_checks',
  {
    stackId: text('stack_id').notNull(),
    service: text('service').notNull(),
    image: text('image').notNull(),
    localDigest: text('local_digest'),
    remoteDigest: text('remote_digest'),
    updateAvailable: integer('update_available').notNull().default(0),
    pinned: integer('pinned').notNull().default(0),
    note: text('note'),
    checkedAt: integer('checked_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.stackId, table.service] })],
);

export const imageRollbacks = sqliteTable('image_rollbacks', {
  id: text('id').primaryKey(),
  stackId: text('stack_id').notNull(),
  service: text('service').notNull(),
  image: text('image').notNull(),
  previousImageId: text('previous_image_id').notNull(),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
});
