import { z } from 'zod';

/**
 * A game template is data, never code: one JSON file describes the image, the
 * ports, the console and the answers the create wizard asks. Everything that
 * runs a template lives in the agent or in core, so adding a game is adding a
 * file here and nothing else.
 */

const envKey = z.string().regex(/^[A-Z][A-Z0-9_]*$/, 'Environment names are uppercase');

export const templatePortSchema = z.object({
  name: z.string().min(1).max(40),
  container: z.number().int().min(1).max(65535),
  protocol: z.enum(['tcp', 'udp']),
  required: z.boolean().optional(),
  /** Bound to 127.0.0.1 only: core reaches it, the network does not. */
  loopback: z.boolean().optional(),
  label: z.string().min(1).max(80),
});

export const templateAnswerSchema = z.discriminatedUnion('type', [
  z.object({
    key: z.string().regex(/^[a-z][A-Za-z0-9]*$/),
    type: z.literal('text'),
    label: z.string().min(1),
    default: z.string(),
    minLength: z.number().int().min(1).max(2000).optional(),
    maxLength: z.number().int().min(1).max(2000).optional(),
  }),
  z.object({
    key: z.string().regex(/^[a-z][A-Za-z0-9]*$/),
    type: z.literal('number'),
    label: z.string().min(1),
    default: z.number(),
    min: z.number().optional(),
    max: z.number().optional(),
  }),
  z.object({
    key: z.string().regex(/^[a-z][A-Za-z0-9]*$/),
    type: z.literal('boolean'),
    label: z.string().min(1),
    default: z.boolean(),
  }),
  z.object({
    key: z.string().regex(/^[a-z][A-Za-z0-9]*$/),
    type: z.literal('select'),
    label: z.string().min(1),
    default: z.string(),
    options: z.array(z.object({ value: z.string(), label: z.string() })).min(1),
  }),
  z.object({
    key: z.string().regex(/^[a-z][A-Za-z0-9]*$/),
    type: z.literal('timezone'),
    label: z.string().min(1),
    default: z.string(),
  }),
]);

export const templateEnvSchema = z.object({
  key: envKey,
  value: z.string().optional(),
  /** `limit`, `heap` or `answer:<key>`. */
  from: z
    .string()
    .regex(/^(limit|heap|answer:[a-z][A-Za-z0-9]*)$/, 'Use "limit", "heap" or "answer:<key>"')
    .optional(),
  format: z.string().max(20).optional(),
  generate: z.literal('secret32').optional(),
  secret: z.boolean().optional(),
  fixed: z.boolean().optional(),
  optional: z.boolean().optional(),
  default: z.string().optional(),
});

export const templateComposeSchema = z.record(z.string(), z.unknown());

export const templateConsoleSchema = z.object({
  mode: z.enum(['stdin', 'rcon', 'log']),
  transport: z.enum(['socket', 'exec']).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  passwordEnv: envKey.optional(),
  exec: z.array(z.string().min(1)).min(1).optional(),
  fallback: z.enum(['stdin', 'log']).optional(),
});

export const templatePlayersSchema = z.object({
  method: z.enum(['rcon', 'log', 'none']),
  command: z.string().min(1).optional(),
  regex: z.string().min(1).optional(),
  /** For `log`: the periodic line with the server's own count, and joins/leaves. */
  countRegex: z.string().min(1).optional(),
  joinRegex: z.string().min(1).optional(),
  leaveRegex: z.string().min(1).optional(),
});

/** A second bind mount beside the data folder, always inside the stack dir. */
export const templateMountSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(60)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'A mount name is one folder name'),
  target: z.string().regex(/^\/[A-Za-z0-9._/-]+$/, 'An absolute container path'),
});

/** A file Hearth writes into the data folder before the first start. */
export const templateSeedFileSchema = z.object({
  path: z
    .string()
    .min(1)
    .max(4096)
    .refine(
      (value) =>
        !value.startsWith('/') &&
        !value.includes('\\') &&
        !value.includes('\0') &&
        value.split('/').every((part) => part !== '' && part !== '.' && part !== '..'),
      'Seed paths are relative and stay inside the data folder',
    ),
  content: z.string().max(256 * 1024),
});

export const templateConfigFileSchema = z.object({
  path: z
    .string()
    .min(1)
    .max(4096)
    .refine(
      (value) =>
        !value.startsWith('/') &&
        !value.includes('\\') &&
        !value.includes('\0') &&
        value.split('/').every((part) => part !== '' && part !== '.' && part !== '..'),
      'Config paths are relative and stay inside the data folder',
    ),
  format: z.enum(['properties', 'json', 'yaml', 'toml', 'ini', 'conf', 'text']),
  restartRequired: z.boolean().default(false),
});

export const templateHealthcheckSchema = z.object({
  type: z.enum(['rcon', 'tcp', 'none']),
  command: z.string().optional(),
  intervalS: z.number().int().min(5).max(600),
  startPeriodS: z.number().int().min(0).max(3600),
});

export const CAP_ALLOWED = ['sys_nice', 'net_admin', 'sys_ptrace'] as const;

const HOST_MOUNT = /^\/(etc)?\/?$/;

/**
 * What no game may ask for, refused when the template loads rather than when
 * someone tries to start it: the host itself, or a way to reach it.
 */
function forbiddenAccess(compose: Record<string, unknown>): string | null {
  const services = compose.services;
  if (!services || typeof services !== 'object') return null;
  for (const [name, service] of Object.entries(services as Record<string, unknown>)) {
    if (!service || typeof service !== 'object') continue;
    const record = service as Record<string, unknown>;
    if (record.privileged) return `Service ${name} asks for privileged access`;
    for (const key of ['network_mode', 'pid', 'ipc']) {
      if (record[key] === 'host') return `Service ${name} asks for the host's ${key}`;
    }
    const volumes = record.volumes;
    if (!Array.isArray(volumes)) continue;
    for (const volume of volumes) {
      const parts = typeof volume === 'string' ? volume.split(':') : [];
      if (parts.some((part) => part === '/var/run/docker.sock' || HOST_MOUNT.test(part))) {
        return `Service ${name} mounts part of the host system`;
      }
    }
  }
  return null;
}

export const gameTemplateSchema = z
  .object({
    $schema: z.string().optional(),
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'Use lowercase letters, digits and dashes'),
    name: z.string().min(1),
    blurb: z.string().min(1),
    vendor: z.string().min(1),
    docsUrl: z.string().url(),
    icon: z.string().min(1),
    image: z.string().min(1),
    memory: z.object({
      minMb: z.number().int().min(1024),
      defaultMb: z.number().int().min(1024),
      recommendedMb: z.number().int().min(1024),
      heapOverheadMb: z.number().int().min(0),
    }),
    ports: z.array(templatePortSchema).min(1),
    dataTarget: z.string().regex(/^\/[A-Za-z0-9._/-]+$/, 'An absolute container path'),
    /** Further folders under the stack dir, mounted at their own paths. */
    mounts: z.array(templateMountSchema).default([]),
    /** The user the game's data folder must belong to, when the image needs one. */
    dataOwner: z
      .object({ uid: z.number().int().nonnegative(), gid: z.number().int().nonnegative() })
      .optional(),
    tty: z.boolean().default(false),
    stdinOpen: z.boolean().default(false),
    /** The container's argv. `{answerKey}` is replaced with that answer. */
    command: z.array(z.string().min(1)).optional(),
    /** Files written into the data folder before the first start. */
    seedFiles: z.array(templateSeedFileSchema).default([]),
    /** `manual` means the image needs a one-time install step Hearth cannot run. */
    install: z.enum(['auto', 'manual']).default('auto'),
    /** Where the template came from, for maintainers. Never shown in the UI. */
    source: z.string().max(500).optional(),
    stopGraceSeconds: z.number().int().min(1).max(600),
    gracefulStop: z
      .object({
        commands: z.array(z.string().min(1)),
        waitMs: z.number().int().min(0).max(120_000),
      })
      .optional(),
    /** Console commands that bracket a backup, so the archive is consistent. */
    backup: z
      .object({
        before: z.array(z.string().min(1)).default([]),
        after: z.array(z.string().min(1)).default([]),
      })
      .default({ before: [], after: [] }),
    capabilities: z
      .object({
        capAdd: z.array(z.enum(CAP_ALLOWED)).default([]),
        /** Why the extra capability is needed; the spec requires an answer. */
        reason: z.string().min(1).optional(),
        extraHosts: z.array(z.string()).default([]),
      })
      .default({ capAdd: [], extraHosts: [] }),
    compose: templateComposeSchema,
    env: z.array(templateEnvSchema).default([]),
    console: templateConsoleSchema,
    players: templatePlayersSchema.default({ method: 'none' }),
    configFiles: z.array(templateConfigFileSchema).default([]),
    answers: z.array(templateAnswerSchema).default([]),
    notes: z.array(z.string()).default([]),
    firstStartSeconds: z.number().int().min(0).max(3600).default(60),
    healthcheck: templateHealthcheckSchema.optional(),
  })
  .superRefine((template, ctx) => {
    if (template.image.endsWith(':latest')) {
      ctx.addIssue({
        code: 'custom',
        message: 'Pin a real image tag, not :latest',
        path: ['image'],
      });
    }
    if (template.image.includes('@sha256:')) {
      ctx.addIssue({
        code: 'custom',
        message: 'A digest pin cannot be updated; name a tag',
        path: ['image'],
      });
    }
    if (template.dataTarget.split('/').filter(Boolean).length === 0) {
      ctx.addIssue({ code: 'custom', message: 'dataTarget names a folder', path: ['dataTarget'] });
    }
    const memory = template.memory;
    if (memory.defaultMb < memory.minMb) {
      ctx.addIssue({
        code: 'custom',
        message: 'defaultMb is below minMb',
        path: ['memory', 'defaultMb'],
      });
    }
    // The heap is `memoryMb - heapOverheadMb` and never under 1 GB. At the
    // floor there must still be room for both, or the game is killed by the
    // kernel the moment it starts.
    if (memory.minMb - memory.heapOverheadMb < 1024) {
      ctx.addIssue({
        code: 'custom',
        message: 'minMb must leave 1 GB for the game after heapOverheadMb',
        path: ['memory', 'minMb'],
      });
    }
    const portNames = new Set<string>();
    const portTargets = new Set<string>();
    for (const [index, port] of template.ports.entries()) {
      if (portNames.has(port.name)) {
        ctx.addIssue({
          code: 'custom',
          message: 'Two ports have the same name',
          path: ['ports', index, 'name'],
        });
      }
      const target = `${port.container}/${port.protocol}`;
      if (portTargets.has(target)) {
        ctx.addIssue({
          code: 'custom',
          message: 'Two ports publish the same container port',
          path: ['ports', index],
        });
      }
      portNames.add(port.name);
      portTargets.add(target);
    }
    const mountNames = new Set<string>();
    const mountTargets = new Set<string>([template.dataTarget]);
    for (const [index, mount] of template.mounts.entries()) {
      if (mountNames.has(mount.name)) {
        ctx.addIssue({
          code: 'custom',
          message: 'Two folders have the same name',
          path: ['mounts', index, 'name'],
        });
      }
      if (mountTargets.has(mount.target)) {
        ctx.addIssue({
          code: 'custom',
          message: 'Two folders are mounted at the same path',
          path: ['mounts', index, 'target'],
        });
      }
      mountNames.add(mount.name);
      mountTargets.add(mount.target);
    }
    if (template.capabilities.capAdd.length > 0 && !template.capabilities.reason) {
      ctx.addIssue({
        code: 'custom',
        message: 'An extra capability needs a reason',
        path: ['capabilities', 'reason'],
      });
    }
    const answerKeys = new Set(template.answers.map((answer) => answer.key));
    for (const [index, answer] of template.answers.entries()) {
      if (answer.type !== 'text') continue;
      if (answer.minLength !== undefined && answer.maxLength !== undefined) {
        if (answer.minLength > answer.maxLength) {
          ctx.addIssue({
            code: 'custom',
            message: 'minLength is larger than maxLength',
            path: ['answers', index],
          });
        }
      }
      if (answer.minLength !== undefined && answer.default !== '') {
        if (answer.default.length < answer.minLength) {
          ctx.addIssue({
            code: 'custom',
            message: 'The default is shorter than minLength',
            path: ['answers', index, 'default'],
          });
        }
      }
    }
    for (const [index, word] of (template.command ?? []).entries()) {
      for (const match of word.matchAll(/\{([A-Za-z][A-Za-z0-9]*)\}/g)) {
        if (!answerKeys.has(match[1] as string)) {
          ctx.addIssue({
            code: 'custom',
            message: `No answer is called ${match[1]}`,
            path: ['command', index],
          });
        }
      }
    }
    if (template.players.method === 'log') {
      if (
        template.players.countRegex === undefined &&
        (template.players.joinRegex === undefined || template.players.leaveRegex === undefined)
      ) {
        ctx.addIssue({
          code: 'custom',
          message: 'Log players need a count line, or both a join and a leave line',
          path: ['players'],
        });
      }
    }
    const access = forbiddenAccess(template.compose);
    if (access) {
      ctx.addIssue({ code: 'custom', message: access, path: ['compose'] });
    }
    if (template.console.port !== undefined) {
      for (const [index, port] of template.ports.entries()) {
        // A loopback binding is how core reaches the console without a bridge
        // IP; anything a client on the network could reach is refused.
        if (port.container === template.console.port && port.loopback !== true) {
          ctx.addIssue({
            code: 'custom',
            message: 'The console port is only ever bound to loopback',
            path: ['ports', index],
          });
        }
      }
    }
    if (template.console.mode === 'rcon' && template.console.transport === 'socket') {
      if (template.console.port === undefined || template.console.passwordEnv === undefined) {
        ctx.addIssue({
          code: 'custom',
          message: 'A socket console names its port and password variable',
          path: ['console'],
        });
      }
    }
    if (template.console.mode === 'rcon' && template.console.transport === 'exec') {
      if (!template.console.exec || template.console.exec.length === 0) {
        ctx.addIssue({
          code: 'custom',
          message: 'An exec console names the command that sends input',
          path: ['console'],
        });
      }
    }
    for (const [index, env] of template.env.entries()) {
      if (env.from?.startsWith('answer:')) {
        const key = env.from.slice('answer:'.length);
        if (!answerKeys.has(key)) {
          ctx.addIssue({
            code: 'custom',
            message: `No answer is called ${key}`,
            path: ['env', index, 'from'],
          });
        }
      }
      if (env.from === undefined && env.value === undefined && env.generate === undefined) {
        ctx.addIssue({
          code: 'custom',
          message: 'An env entry needs a value, a source or a generator',
          path: ['env', index],
        });
      }
    }
  });

export type GameTemplate = z.infer<typeof gameTemplateSchema>;
export type TemplateAnswer = z.infer<typeof templateAnswerSchema>;
export type TemplatePort = z.infer<typeof templatePortSchema>;
export type TemplateConfigFile = z.infer<typeof templateConfigFileSchema>;
