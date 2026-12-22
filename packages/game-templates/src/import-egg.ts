import { gameTemplateSchema, templateConfigFileSchema, type GameTemplate } from './schema.js';

/**
 * A Pterodactyl egg is a game template in another dialect: an image, a startup
 * line, variables and config files. This converts the metadata only. An egg's
 * install script is never run or copied: it is arbitrary root shell.
 */

export type EggImportOptions = {
  /** Which docker image to use, by label or exact reference. */
  image?: string;
  /** The game's container port, when the egg does not name one. */
  port?: number;
  protocol?: 'tcp' | 'udp';
  id?: string;
  dataTarget?: string;
  /** Write the template even when the egg has an install script. */
  curate?: boolean;
};

/** Refused on purpose; `script` is the install step we will not run. */
export class EggImportRefused extends Error {
  readonly script: string | null;
  constructor(message: string, script: string | null = null) {
    super(message);
    this.name = 'EggImportRefused';
    this.script = script;
  }
}

type EggVariable = {
  name?: string;
  description?: string;
  env_variable?: string;
  default_value?: string;
  user_viewable?: boolean;
  rules?: string;
};

type Egg = {
  name?: string;
  description?: string;
  docker_images?: Record<string, string>;
  startup?: string;
  config?: {
    files?: Record<string, unknown>;
    stop?: string;
  };
  stop?: string;
  scripts?: { installation?: { script?: string } };
  variables?: EggVariable[];
};

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'imported-game'
  );
}

/** `WORLD_NAME` → `worldName`, the answer key shape the templates use. */
function answerKey(envName: string, taken: Set<string>): string {
  const parts = envName.toLowerCase().split('_').filter(Boolean);
  let key = parts
    .map((part, index) => (index === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1)))
    .join('');
  if (!/^[a-z]/.test(key)) key = `v${key}`;
  key = key.replace(/[^A-Za-z0-9]/g, '');
  let unique = key;
  let suffix = 1;
  while (taken.has(unique)) {
    suffix += 1;
    unique = `${key}${suffix}`;
  }
  taken.add(unique);
  return unique;
}

function formatOf(path: string): 'properties' | 'json' | 'yaml' | 'toml' | 'ini' | 'conf' | 'text' {
  const extension = path.split('.').pop()?.toLowerCase() ?? '';
  if (extension === 'properties') return 'properties';
  if (extension === 'json') return 'json';
  if (extension === 'yml' || extension === 'yaml') return 'yaml';
  if (extension === 'toml') return 'toml';
  if (extension === 'ini') return 'ini';
  if (extension === 'conf' || extension === 'cfg') return 'conf';
  return 'text';
}

function pickImage(egg: Egg, options: EggImportOptions): string {
  const images = Object.entries(egg.docker_images ?? {});
  if (images.length === 0) throw new EggImportRefused('This egg names no Docker image.');
  let image: string | undefined;
  if (options.image) {
    image =
      images.find(([label, value]) => label === options.image || value === options.image)?.[1] ??
      undefined;
    if (!image) {
      throw new EggImportRefused(
        `The egg has no image called "${options.image}". It offers: ${images
          .map(([label, value]) => `${label} (${value})`)
          .join(', ')}.`,
      );
    }
  } else if (images.length === 1) {
    image = images[0]?.[1];
  } else {
    throw new EggImportRefused(
      `This egg offers ${images.length} images. Say which one with --image. It offers: ${images
        .map(([label, value]) => `${label} (${value})`)
        .join(', ')}.`,
    );
  }
  if (!image || image.endsWith(':latest') || image.includes('@sha256:')) {
    throw new EggImportRefused(
      'That image is tagged :latest (or pinned by digest). Pick a real version tag.',
    );
  }
  return image;
}

/** The first numeric port default in the variables, or an explicit --port. */
function pickPort(egg: Egg, options: EggImportOptions): number {
  if (options.port !== undefined) {
    if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
      throw new EggImportRefused('--port must be a number between 1 and 65535.');
    }
    return options.port;
  }
  for (const variable of egg.variables ?? []) {
    if (!/port/i.test(variable.env_variable ?? '')) continue;
    const value = Number(variable.default_value);
    if (Number.isInteger(value) && value >= 1 && value <= 65535) return value;
  }
  throw new EggImportRefused(
    'This egg does not say which port the game uses. Say it with --port <number>.',
  );
}

function splitStartup(startup: string, values: Map<string, string>): string[] {
  if (/[;&|<>`]|\$\(/.test(startup)) {
    throw new EggImportRefused(
      'The startup line is a shell command with pipes, redirects or substitutions, which Hearth cannot express safely.',
    );
  }
  return startup
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) =>
      word.replace(/\{\{\s*([A-Z][A-Z0-9_]*)\s*\}\}/g, (_all, name: string) => {
        const value = values.get(name);
        if (value === undefined) {
          throw new EggImportRefused(
            `The startup line uses {{${name}}} but the egg does not define it.`,
          );
        }
        return value;
      }),
    );
}

function convertVariables(egg: Egg): {
  answers: Record<string, unknown>[];
  env: Record<string, unknown>[];
  startupValues: Map<string, string>;
} {
  const answers: Record<string, unknown>[] = [];
  const env: Record<string, unknown>[] = [];
  const taken = new Set<string>();
  const startupValues = new Map<string, string>();
  for (const variable of egg.variables ?? []) {
    const envName = variable.env_variable ?? '';
    if (!/^[A-Z][A-Z0-9_]*$/.test(envName)) continue;
    const rules = (variable.rules ?? '').split('|').filter(Boolean);
    const defaultValue = variable.default_value ?? '';
    if (variable.user_viewable === false) {
      env.push({ key: envName, value: defaultValue });
      startupValues.set(envName, defaultValue);
      continue;
    }
    const key = answerKey(envName, taken);
    startupValues.set(envName, `{${key}}`);
    const inRule = rules.find((rule) => rule.startsWith('in:'));
    const between = rules.find((rule) => rule.startsWith('between:'));
    let answer: Record<string, unknown>;
    if (rules.includes('boolean')) {
      answer = {
        key,
        type: 'boolean',
        label: variable.name || envName,
        default: /^(true|1|yes)$/i.test(defaultValue),
      };
    } else if (inRule) {
      const options = (inRule.slice(3) || '')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean)
        .map((value) => ({ value, label: value }));
      answer = {
        key,
        type: 'select',
        label: variable.name || envName,
        options,
        default: options.some((option) => option.value === defaultValue)
          ? defaultValue
          : (options[0]?.value ?? ''),
      };
    } else if (rules.includes('integer') || rules.includes('numeric') || between) {
      const bounds = between ? between.slice('between:'.length).split(',') : [];
      const min = bounds[0] !== undefined ? Number(bounds[0]) : undefined;
      const max = bounds[1] !== undefined ? Number(bounds[1]) : undefined;
      const parsed = Number(defaultValue);
      answer = {
        key,
        type: 'number',
        label: variable.name || envName,
        default: Number.isFinite(parsed) ? parsed : (min ?? 0),
        ...(min !== undefined && Number.isFinite(min) ? { min } : {}),
        ...(max !== undefined && Number.isFinite(max) ? { max } : {}),
      };
    } else {
      answer = {
        key,
        type: 'text',
        label: variable.name || envName,
        default: defaultValue,
        ...(rules.includes('required') ? { minLength: 1 } : {}),
      };
    }
    answers.push(answer);
    env.push({ key: envName, from: `answer:${key}` });
  }
  return { answers, env, startupValues };
}

export function convertEgg(raw: unknown, options: EggImportOptions = {}): GameTemplate {
  if (!raw || typeof raw !== 'object') throw new EggImportRefused('That file is not an egg.');
  const egg = raw as Egg;
  if (!egg.name) throw new EggImportRefused('The egg has no name.');
  const script = egg.scripts?.installation?.script?.trim() ?? '';
  if (script.length > 0 && options.curate !== true) {
    throw new EggImportRefused(
      'This egg runs an install script, which Hearth will not run. Use --curate to write a template that asks for the install step by hand.',
      script,
    );
  }
  const image = pickImage(egg, options);
  const port = pickPort(egg, options);
  const dataTarget = options.dataTarget ?? '/data';
  const { answers, env, startupValues } = convertVariables(egg);
  const startup = splitStartup(egg.startup ?? '', startupValues);

  const configFiles: Record<string, unknown>[] = [];
  for (const path of Object.keys(egg.config?.files ?? {})) {
    const prefix = `${dataTarget}/`;
    if (!path.startsWith(prefix)) continue;
    const relative = path.slice(prefix.length);
    try {
      const file = templateConfigFileSchema.parse({
        path: relative,
        format: formatOf(relative),
        restartRequired: false,
      });
      configFiles.push({
        path: file.path,
        format: file.format,
        restartRequired: file.restartRequired,
      });
    } catch {
      // A path the scope guard would refuse is not offered as a settings file.
    }
  }

  const stop = (egg.config?.stop ?? egg.stop ?? '').trim();
  const gracefulStop = /^(stop|end|quit|exit)$/i.test(stop)
    ? { commands: [stop.toLowerCase()], waitMs: 5000 }
    : undefined;

  const template = {
    id: options.id ?? slugify(egg.name),
    name: egg.name,
    blurb: (egg.description ?? `A ${egg.name} server.`).replace(/\s+/g, ' ').slice(0, 200),
    vendor: image.split('/').slice(0, -1).join('/') || 'imported',
    docsUrl: 'https://pterodactyl.io',
    icon: 'egg',
    image,
    memory: { minMb: 1024, defaultMb: 2048, recommendedMb: 4096, heapOverheadMb: 0 },
    ports: [
      {
        name: 'game',
        container: port,
        protocol: options.protocol ?? 'tcp',
        required: true,
        label: 'Game port',
      },
    ],
    dataTarget,
    tty: true,
    stdinOpen: true,
    stopGraceSeconds: 60,
    ...(gracefulStop ? { gracefulStop } : {}),
    compose: { services: { server: { image: '${IMAGE}', restart: 'unless-stopped' } } },
    ...(startup.length > 0 ? { command: startup } : {}),
    env,
    console: { mode: 'stdin' },
    players: { method: 'none' },
    configFiles,
    answers,
    install: options.curate === true && script.length > 0 ? 'manual' : 'auto',
    ...(options.curate === true && script.length > 0
      ? {
          notes: [
            'This game needs a one-time install step the first time it starts. See its documentation.',
          ],
        }
      : {}),
    source: `Pterodactyl egg: ${egg.name}`,
    firstStartSeconds: 120,
  };
  return gameTemplateSchema.parse(template);
}
