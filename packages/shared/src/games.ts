import { z } from 'zod';

/**
 * Game servers on the wire. The browser never sends an absolute path or a
 * compose file: it names a template, answers, limits, and paths relative to
 * the game's data folder.
 */

export const gameConsoleModeSchema = z.enum(['stdin', 'rcon', 'rest', 'log']);
export const rconTransportSchema = z.enum(['socket', 'exec']);
export const gameStateSchema = z.enum(['running', 'starting', 'stopping', 'stopped', 'unknown']);

export const gameLimitsSchema = z.object({
  cpus: z.number().positive(),
  memoryMb: z.number().int().positive(),
});

export const gameAnswerValueSchema = z.union([z.string(), z.number(), z.boolean()]);

export const templateAnswerSchema = z.discriminatedUnion('type', [
  z.object({
    key: z.string(),
    type: z.literal('text'),
    label: z.string(),
    default: z.string(),
    minLength: z.number().int().positive().optional(),
    maxLength: z.number().int().positive().optional(),
  }),
  z.object({
    key: z.string(),
    type: z.literal('number'),
    label: z.string(),
    default: z.number(),
    min: z.number().optional(),
    max: z.number().optional(),
  }),
  z.object({
    key: z.string(),
    type: z.literal('boolean'),
    label: z.string(),
    default: z.boolean(),
  }),
  z.object({
    key: z.string(),
    type: z.literal('select'),
    label: z.string(),
    default: z.string(),
    options: z.array(z.object({ value: z.string(), label: z.string() })),
  }),
  z.object({
    key: z.string(),
    type: z.literal('timezone'),
    label: z.string(),
    default: z.string(),
  }),
]);

export const templateSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  blurb: z.string(),
  vendor: z.string(),
  docsUrl: z.string(),
  icon: z.string(),
  image: z.string(),
  memory: z.object({
    minMb: z.number().int(),
    defaultMb: z.number().int(),
    recommendedMb: z.number().int(),
    heapOverheadMb: z.number().int(),
  }),
  ports: z.array(
    z.object({
      name: z.string(),
      container: z.number().int(),
      protocol: z.enum(['tcp', 'udp']),
      required: z.boolean().optional(),
      label: z.string(),
    }),
  ),
  answers: z.array(templateAnswerSchema),
  configFiles: z.array(
    z.object({
      path: z.string(),
      format: z.enum(['properties', 'json', 'yaml', 'toml', 'ini', 'conf', 'text']),
      restartRequired: z.boolean(),
    }),
  ),
  notes: z.array(z.string()),
  firstStartSeconds: z.number().int(),
  consoleMode: z.enum(['stdin', 'rcon', 'log']),
  install: z.enum(['auto', 'manual']),
});

export const playerCountSchema = z.object({
  online: z.number().int().nonnegative().nullable(),
  max: z.number().int().nonnegative().nullable(),
  names: z.array(z.string()).nullable(),
  estimated: z.boolean().optional(),
  unknownReason: z.string().optional(),
});

export const gameUsageSchema = z.object({
  cpuPct: z.number().nonnegative().nullable(),
  memUsed: z.number().nonnegative().nullable(),
  memLimit: z.number().nonnegative().nullable(),
});

export const gameSummarySchema = z.object({
  id: z.string(),
  hostId: z.string(),
  stackId: z.string(),
  templateId: z.string(),
  name: z.string(),
  icon: z.string(),
  state: gameStateSchema,
  appState: z.string().nullable(),
  consoleMode: gameConsoleModeSchema,
  gamePort: z.number().int().nullable(),
  limits: gameLimitsSchema,
  players: playerCountSchema.nullable(),
  usage: gameUsageSchema.nullable(),
  startedAt: z.number().int().nonnegative().nullable(),
});

export const gameDetailSchema = gameSummarySchema.extend({
  dataTarget: z.string(),
  settings: z.record(z.string(), gameAnswerValueSchema),
  configFiles: z.array(
    z.object({
      path: z.string(),
      format: z.enum(['properties', 'json', 'yaml', 'toml', 'ini', 'conf', 'text']),
      restartRequired: z.boolean(),
    }),
  ),
  ports: z.array(
    z.object({
      name: z.string(),
      container: z.number().int(),
      protocol: z.string(),
      host: z.number().int().nullable(),
    }),
  ),
  backups: z.array(
    z.object({
      id: z.string(),
      bytes: z.number().int(),
      reason: z.string(),
      createdAt: z.number().int(),
    }),
  ),
  autoBackup: z.boolean(),
  backupKeep: z.number().int(),
  backupHour: z.number().int(),
});

export const createGameRequestSchema = z.object({
  templateId: z.string().min(1),
  displayName: z.string().trim().min(1).max(60),
  eulaAccepted: z.literal(true),
  answers: z.record(z.string(), gameAnswerValueSchema).optional(),
  limits: gameLimitsSchema,
  gamePort: z.number().int().min(1).max(65535).optional(),
});

export const createGameResponseSchema = z.object({
  gameId: z.string(),
  stackId: z.string(),
  state: gameStateSchema,
  jobId: z.string().nullable(),
});

export const updateGameLimitsRequestSchema = z.object({
  limits: gameLimitsSchema,
  confirmRunning: z.boolean().optional(),
});

export const gameCommandRequestSchema = z.object({
  command: z.string().min(1).max(1000),
});

export const gameCommandResponseSchema = z.object({
  output: z.string().nullable(),
});

export const gameActionResponseSchema = z.object({
  jobId: z.string(),
});

export const deleteGameRequestSchema = z.object({
  confirm: z.literal(true),
  confirmText: z.string().min(1),
  deleteData: z.boolean(),
  eraseData: z.boolean().optional(),
});

export const fileEntrySchema = z.object({
  name: z.string(),
  type: z.enum(['file', 'dir', 'symlink', 'other']),
  size: z.number().int().nonnegative(),
  mtime: z.number().int().nonnegative(),
});

export const fileListSchema = z.object({
  path: z.string(),
  entries: z.array(fileEntrySchema),
});

export const fileContentSchema = z.object({
  path: z.string(),
  content: z.string(),
  encoding: z.enum(['utf8', 'base64']),
  truncated: z.boolean(),
  binary: z.boolean(),
  size: z.number().int().nonnegative(),
});

export const writeFileRequestSchema = z.object({
  path: z.string().min(1).max(4096),
  content: z.string().max(2 * 1024 * 1024),
  createBackup: z.boolean().optional(),
});

export const fileOpRequestSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('mkdir'), path: z.string().min(1) }),
  z.object({ op: z.literal('rename'), path: z.string().min(1), to: z.string().min(1) }),
  z.object({ op: z.literal('delete'), path: z.string().min(1) }),
  z.object({ op: z.literal('zip'), path: z.string().min(1), to: z.string().min(1) }),
  z.object({ op: z.literal('unzip'), path: z.string().min(1), to: z.string().min(1) }),
]);

export const gameConfigSchema = z.object({
  path: z.string(),
  format: z.enum(['properties', 'json', 'yaml', 'toml', 'ini', 'conf', 'text']),
  restartRequired: z.boolean(),
  /** The parsed document: a list of entries so order and comments survive. */
  document: z.unknown(),
  raw: z.string(),
  truncated: z.boolean(),
});

/** Edit named settings only: the agent keeps every other line as it was. */
export const updateGameConfigRequestSchema = z.object({
  path: z.string().min(1).max(4096),
  values: z.record(z.string().max(200), z.string().max(2000)),
});

export const backupSummarySchema = z.object({
  id: z.string(),
  bytes: z.number().int(),
  reason: z.string(),
  createdAt: z.number().int(),
});

export const createBackupResponseSchema = z.object({ backup: backupSummarySchema });

export const restoreBackupRequestSchema = z.object({ confirm: z.literal(true) });

export const restoreBackupResponseSchema = z.object({
  jobId: z.string(),
  previousDataPath: z.string().nullable(),
});

export const backupSettingsRequestSchema = z.object({
  autoBackup: z.boolean().optional(),
  backupKeep: z.number().int().min(1).max(20).optional(),
  backupHour: z.number().int().min(0).max(23).optional(),
});

/** Console replies are merged into the log feed with this prefix (docs/04). */
export const CONSOLE_REPLY_PREFIX = '› ';

/** What the page sends to a `gamelog` stream: a command, or closing the pane. */
export const gameConsoleClientFrameSchema = z.discriminatedUnion('t', [
  z.object({ t: z.literal('command'), d: z.string().min(1).max(1000) }),
  z.object({ t: z.literal('close') }),
]);
export type GameConsoleClientFrame = z.infer<typeof gameConsoleClientFrameSchema>;

/** What a `gamelog` stream sends back: one reply (or refusal) per command. */
export const gameConsoleServerFrameSchema = z.discriminatedUnion('t', [
  z.object({ t: z.literal('out'), d: z.string() }),
  z.object({ t: z.literal('error'), code: z.string(), message: z.string() }),
]);
export type GameConsoleServerFrame = z.infer<typeof gameConsoleServerFrameSchema>;

export type GameConsoleMode = z.infer<typeof gameConsoleModeSchema>;
export type GameState = z.infer<typeof gameStateSchema>;
export type GameLimits = z.infer<typeof gameLimitsSchema>;
export type GameAnswerValue = z.infer<typeof gameAnswerValueSchema>;
export type TemplateSummary = z.infer<typeof templateSummarySchema>;
export type PlayerCount = z.infer<typeof playerCountSchema>;
export type GameUsage = z.infer<typeof gameUsageSchema>;
export type GameSummary = z.infer<typeof gameSummarySchema>;
export type GameDetail = z.infer<typeof gameDetailSchema>;
export type CreateGameRequest = z.infer<typeof createGameRequestSchema>;
export type CreateGameResponse = z.infer<typeof createGameResponseSchema>;
export type UpdateGameLimitsRequest = z.infer<typeof updateGameLimitsRequestSchema>;
export type GameCommandRequest = z.infer<typeof gameCommandRequestSchema>;
export type GameCommandResponse = z.infer<typeof gameCommandResponseSchema>;
export type GameActionResponse = z.infer<typeof gameActionResponseSchema>;
export type DeleteGameRequest = z.infer<typeof deleteGameRequestSchema>;
export type FileEntry = z.infer<typeof fileEntrySchema>;
export type FileList = z.infer<typeof fileListSchema>;
export type FileContent = z.infer<typeof fileContentSchema>;
export type WriteFileRequest = z.infer<typeof writeFileRequestSchema>;
export type FileOpRequest = z.infer<typeof fileOpRequestSchema>;
export type GameConfig = z.infer<typeof gameConfigSchema>;
export type UpdateGameConfigRequest = z.infer<typeof updateGameConfigRequestSchema>;
export type BackupSummary = z.infer<typeof backupSummarySchema>;
export type CreateBackupResponse = z.infer<typeof createBackupResponseSchema>;
export type RestoreBackupRequest = z.infer<typeof restoreBackupRequestSchema>;
export type RestoreBackupResponse = z.infer<typeof restoreBackupResponseSchema>;
export type BackupSettingsRequest = z.infer<typeof backupSettingsRequestSchema>;
