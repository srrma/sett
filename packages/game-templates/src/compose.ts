import { randomBytes } from 'node:crypto';

import type { GameTemplate } from './schema.js';

/**
 * One template plus one set of answers becomes the compose file on disk.
 * This is the only place a game's container is described, so the reject rules
 * from the spec live here too: nothing a template says can make a container
 * privileged or publish its console port.
 */

export type GameAnswers = Record<string, string | number | boolean>;

export type GameLimits = { cpus: number; memoryMb: number };

/** What the machine has, so a limit can be refused before Docker refuses it. */
export type HostCapacity = { cores: number; memTotal: number };

export type GeneratedGame = {
  compose: string;
  /** Values that are fine to read in the compose file. */
  env: Record<string, string>;
  /**
   * Values the compose file only refers to as `${NAME}`. They belong in the
   * stack's `.env`, which is not world-readable, never in the compose file.
   */
  secrets: Record<string, string>;
  /** Host port for each published template port, keyed by port name. */
  ports: Record<string, number>;
  /** The limits as written into the compose file: rounded, never below the floor. */
  limits: GameLimits;
  /** Files to write into the data folder before the first start. */
  files: { path: string; content: string }[];
};

export class TemplateRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TemplateRejectedError';
  }
}

function yamlScalar(value: string): string {
  // Compose accepts a quoted scalar for every string; quoting only when needed
  // keeps the generated file readable. A plain scalar never contains `$`. In a
  // quoted one `$$` is Compose's spelling of a literal dollar sign, so an
  // answer such as "Costs $5" is not read as a variable named `5`.
  if (/^[A-Za-z0-9_.:/@+-]+$/.test(value) && !/^(true|false|null|yes|no|on|off)$/i.test(value)) {
    return value;
  }
  return yamlQuoted(value);
}

/** Always a YAML string: an argv item like "7777" must not become a number. */
function yamlQuoted(value: string): string {
  // The function form matters: a string replacement would read `$$` as
  // "one dollar" and change nothing.
  return JSON.stringify(value.replace(/\$/g, () => '$$'));
}

export function defaultAnswers(template: GameTemplate): GameAnswers {
  const answers: GameAnswers = {};
  for (const answer of template.answers) answers[answer.key] = answer.default;
  return answers;
}

function coerceAnswers(template: GameTemplate, input: GameAnswers): GameAnswers {
  const answers: GameAnswers = {};
  for (const answer of template.answers) {
    const raw = input[answer.key];
    const value = raw === undefined || raw === '' ? answer.default : raw;
    if (answer.type === 'number') {
      const number = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(number)) {
        throw new TemplateRejectedError(`"${answer.label}" must be a number.`);
      }
      if (answer.min !== undefined && number < answer.min) {
        throw new TemplateRejectedError(`"${answer.label}" must be at least ${answer.min}.`);
      }
      if (answer.max !== undefined && number > answer.max) {
        throw new TemplateRejectedError(`"${answer.label}" must be at most ${answer.max}.`);
      }
      answers[answer.key] = number;
      continue;
    }
    if (answer.type === 'boolean') {
      answers[answer.key] = value === true || value === 'true';
      continue;
    }
    const text = String(value);
    if (answer.type === 'text') {
      if (answer.minLength !== undefined && text.length < answer.minLength) {
        throw new TemplateRejectedError(
          `"${answer.label}" must be at least ${answer.minLength} characters.`,
        );
      }
      if (answer.maxLength !== undefined && text.length > answer.maxLength) {
        throw new TemplateRejectedError(
          `"${answer.label}" is longer than ${answer.maxLength} characters.`,
        );
      }
    }
    if (answer.type === 'select' && !answer.options.some((option) => option.value === text)) {
      throw new TemplateRejectedError(`"${answer.label}" is not one of the offered choices.`);
    }
    answers[answer.key] = text;
  }
  return answers;
}

/** The ceiling the spec sets: twice the cores, and all memory but 2 GB. */
export function maxLimits(host: HostCapacity): { cpus: number; memoryMb: number } | null {
  if (!(host.cores > 0) || !(host.memTotal > 0)) return null;
  return { cpus: host.cores * 2, memoryMb: Math.floor(host.memTotal / (1024 * 1024)) - 2048 };
}

export function validateLimits(
  template: GameTemplate,
  limits: GameLimits,
  host?: HostCapacity | null,
): GameLimits {
  if (!Number.isFinite(limits.cpus) || limits.cpus <= 0) {
    throw new TemplateRejectedError('Choose how much of the processor the server may use.');
  }
  if (!Number.isFinite(limits.memoryMb) || limits.memoryMb < template.memory.minMb) {
    throw new TemplateRejectedError(
      `${template.name} needs at least ${Math.ceil(template.memory.minMb / 1024)} GB of memory.`,
    );
  }
  const cpus = Math.round(limits.cpus * 2) / 2;
  const memoryMb = Math.round(limits.memoryMb);
  if (cpus < 0.5) {
    throw new TemplateRejectedError('Give the server at least half a processor core.');
  }
  const ceiling = host ? maxLimits(host) : null;
  if (host && ceiling) {
    if (cpus > ceiling.cpus) {
      throw new TemplateRejectedError(
        `This machine has ${host.cores} cores, so a server may use at most ${ceiling.cpus}.`,
      );
    }
    if (memoryMb > ceiling.memoryMb) {
      throw new TemplateRejectedError(
        `This machine has ${Math.floor(host.memTotal / (1024 * 1024 * 1024))} GB of memory. ` +
          `Leave 2 GB for the system and choose at most ${ceiling.memoryMb} MB.`,
      );
    }
  }
  return { cpus, memoryMb };
}

/** The heap the game gets, and the rest the JVM and the OS need. */
export function heapMb(template: GameTemplate, memoryMb: number): number {
  return Math.max(1024, memoryMb - template.memory.heapOverheadMb);
}

/**
 * The host port of every template port, keyed by name. The first port takes
 * the chosen game port and each further distinct container port takes the next
 * number up, so a game with three ports never publishes two of them on one
 * host port. Two entries on the same container port (tcp and udp) share one.
 */
export function hostPorts(template: GameTemplate, gamePort: number): Record<string, number> {
  if (!Number.isInteger(gamePort) || gamePort < 1 || gamePort > 65535) {
    throw new TemplateRejectedError('Choose a port between 1 and 65535.');
  }
  const ports: Record<string, number> = {};
  const byContainer = new Map<number, number>();
  let next = gamePort;
  for (const port of template.ports) {
    const shared = byContainer.get(port.container);
    if (shared !== undefined) {
      ports[port.name] = shared;
      continue;
    }
    if (next > 65535) {
      throw new TemplateRejectedError(
        `${template.name} needs ${template.ports.length} ports, and ${gamePort} leaves no room ` +
          'for all of them. Choose a lower port.',
      );
    }
    ports[port.name] = next;
    byContainer.set(port.container, next);
    next += 1;
  }
  return ports;
}

export function generateGame(input: {
  template: GameTemplate;
  slug: string;
  answers?: GameAnswers;
  limits: GameLimits;
  gamePort: number;
  /** Known secret values, so regenerating the file does not change them. */
  secrets?: Record<string, string>;
  host?: HostCapacity | null;
}): GeneratedGame {
  const { template, slug, gamePort } = input;
  const limits = validateLimits(template, input.limits, input.host);
  const answers = coerceAnswers(template, input.answers ?? {});
  const env: Record<string, string> = {};
  const secrets: Record<string, string> = {};

  const set = (entry: { key: string; secret?: boolean }, value: string): void => {
    if (entry.secret) secrets[entry.key] = value;
    else env[entry.key] = value;
  };

  for (const entry of template.env) {
    if (entry.from === 'limit') {
      set(entry, (entry.format ?? '{mb}M').replaceAll('{mb}', String(limits.memoryMb)));
      continue;
    }
    if (entry.from === 'heap') {
      const mb = heapMb(template, limits.memoryMb);
      set(entry, (entry.format ?? '{mb}M').replaceAll('{mb}', String(mb)));
      continue;
    }
    if (entry.from?.startsWith('answer:')) {
      const key = entry.from.slice('answer:'.length);
      const value = answers[key];
      if (value === undefined) {
        if (!entry.optional) set(entry, entry.default ?? '');
        continue;
      }
      set(entry, String(value));
      continue;
    }
    if (entry.generate === 'secret32') {
      secrets[entry.key] = input.secrets?.[entry.key] ?? randomBytes(24).toString('base64url');
      continue;
    }
    if (entry.value !== undefined) set(entry, entry.value);
  }

  // The compose file names a secret only as a variable; Compose fills it in
  // from the stack's `.env`.
  const environment: Record<string, string> = { ...env };
  for (const key of Object.keys(secrets)) environment[key] = `\${${key}}`;

  const ports = hostPorts(template, gamePort);
  const portLines: string[] = [];
  for (const port of template.ports) {
    const hostPort = ports[port.name] as number;
    portLines.push(
      port.loopback === true
        ? `      - "127.0.0.1:${hostPort}:${port.container}/${port.protocol}"`
        : `      - "${hostPort}:${port.container}/${port.protocol}"`,
    );
  }

  const common = (template.compose.services as Record<string, Record<string, unknown>> | undefined)
    ?.server;
  if (common && (common.privileged || common.network_mode || common.pid || common.ipc)) {
    throw new TemplateRejectedError('That template asks for more access than a game may have.');
  }

  const capAdd = template.capabilities.capAdd;
  const extraHosts = template.capabilities.extraHosts;

  const lines: string[] = ['services:', '  server:', `    image: ${yamlScalar(template.image)}`];
  lines.push(`    container_name: ${yamlScalar(`hearth-${slug}`)}`);
  lines.push('    restart: unless-stopped');
  lines.push('    security_opt: ["no-new-privileges:true"]');
  lines.push('    pids_limit: 512');
  lines.push(`    stop_grace_period: ${template.stopGraceSeconds}s`);
  if (template.tty) lines.push('    tty: true');
  if (template.stdinOpen) lines.push('    stdin_open: true');
  lines.push('    ports:');
  lines.push(...portLines);
  lines.push('    volumes:');
  lines.push(`      - ./data:${template.dataTarget}`);
  for (const mount of template.mounts) {
    lines.push(`      - ./${mount.name}:${mount.target}`);
  }
  if (template.command && template.command.length > 0) {
    lines.push('    command:');
    for (const word of template.command) {
      const resolved = word.replace(/\{([A-Za-z][A-Za-z0-9]*)\}/g, (_all, key: string) =>
        String(answers[key] ?? ''),
      );
      lines.push(`      - ${yamlQuoted(resolved)}`);
    }
  }
  if (Object.keys(environment).length > 0) {
    lines.push('    environment:');
    for (const key of Object.keys(environment)) {
      // A secret is written as the variable itself, for Compose to fill in
      // from `.env`; that name must not go through the dollar escaping.
      lines.push(
        key in secrets
          ? `      ${key}: \${${key}}`
          : `      ${key}: ${yamlScalar(environment[key] ?? '')}`,
      );
    }
  }
  lines.push('    deploy:');
  lines.push('      resources:');
  lines.push('        limits:');
  lines.push(`          cpus: "${limits.cpus}"`);
  lines.push(`          memory: ${limits.memoryMb}M`);
  // Compose v5 refuses a service-level pids_limit that the deploy block
  // does not repeat, even though both say the same thing.
  lines.push('          pids: 512');
  lines.push(`    mem_limit: ${limits.memoryMb}M`);
  lines.push(`    cpus: ${limits.cpus}`);
  if (capAdd.length > 0) {
    lines.push('    cap_add:');
    for (const cap of capAdd) lines.push(`      - ${cap}`);
  }
  if (extraHosts.length > 0) {
    lines.push('    extra_hosts:');
    for (const host of extraHosts) lines.push(`      - ${yamlScalar(host)}`);
  }
  lines.push('    labels:');
  lines.push('      hearth.managed: "true"');

  return {
    compose: `${lines.join('\n')}\n`,
    env,
    secrets,
    ports,
    limits,
    files: template.seedFiles.map((file) => ({ path: file.path, content: file.content })),
  };
}
