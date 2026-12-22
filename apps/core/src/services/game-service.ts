import { chownSync, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { and, desc, eq, inArray } from 'drizzle-orm';
import {
  defaultAnswers,
  generateGame,
  hostPorts,
  TemplateRejectedError,
  type GameAnswers,
  type GameLimits,
  type GameTemplate,
  type HostCapacity,
} from '@hearth/game-templates';
import {
  CONSOLE_REPLY_PREFIX,
  type BackupSettingsRequest,
  type BackupSummary,
  type CreateGameRequest,
  type CreateGameResponse,
  type GameDetail,
  type GameSummary,
  type GameUsage,
  type PlayerCount,
  type TemplateSummary,
} from '@hearth/shared';

import type { AppDatabase } from '../db/index.js';
import { apps, backups, games, stacks as stacksTable } from '../db/schema.js';
import { newId } from '../ids.js';
import { createWindowLimiter } from '../security/rate-limit.js';
import { decryptSecret, encryptSecret } from '../security/secrets.js';
import type { AgentClient } from '../transport/types.js';
import { writeAudit } from './audit-service.js';
import type { EventBus } from './event-bus.js';
import { PortInUseError, type StackService } from './stack-service.js';

type GameRow = typeof games.$inferSelect;
type StackRow = typeof stacksTable.$inferSelect;

/** What the agent needs to reach a game's console without a published port. */
export type RconTargetJson =
  | { transport: 'socket'; host: string; port: number; password: string }
  | { transport: 'exec'; containerId: string; args: string[] };

export type GameMeta = { userId?: string; ip?: string };

export class GameInvalid extends Error {
  constructor(
    message: string,
    readonly detail?: string,
  ) {
    super(message);
    this.name = 'GameInvalid';
  }
}

export class GameNotFound extends Error {
  constructor() {
    super('That game is not here. It may have been deleted.');
    this.name = 'GameNotFound';
  }
}

export class GameBusy extends Error {
  constructor() {
    super('That game is doing something else. Wait for it to finish.');
    this.name = 'GameBusy';
  }
}

/** The documented per-minute ceiling on console commands. */
export class GameRateLimited extends Error {
  readonly retryAfterSeconds: number;
  constructor(retryAfterSeconds: number) {
    super('Too many changes at once. Wait a moment.');
    this.name = 'GameRateLimited';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** A log-only console: the game has no way to take input. */
export class GameConsoleReadOnly extends Error {
  constructor() {
    super('This game’s console is read-only: it has no way to take commands.');
    this.name = 'GameConsoleReadOnly';
  }
}

/** The server is running but its console did not answer (still starting, or wedged). */
export class GameConsoleUnavailable extends Error {
  constructor(message = 'The game did not answer its console. It may still be starting.') {
    super(message);
    this.name = 'GameConsoleUnavailable';
  }
}

export type GameService = {
  templates(): TemplateSummary[];
  list(): Promise<GameSummary[]>;
  find(id: string): GameSummary;
  detail(id: string): Promise<GameDetail>;
  create(input: CreateGameRequest, meta: GameMeta): Promise<CreateGameResponse>;
  action(
    id: string,
    action: 'start' | 'stop' | 'restart',
    meta: GameMeta,
  ): Promise<{ jobId: string }>;
  command(id: string, command: string, meta?: GameMeta): Promise<{ output: string | null }>;
  players(id: string): Promise<PlayerCount>;
  setLimits(
    id: string,
    limits: GameLimits,
    confirmRunning: boolean,
    meta: GameMeta,
  ): Promise<{ jobId: string }>;
  remove(
    id: string,
    input: { confirm: boolean; confirmText: string; deleteData: boolean },
    meta: GameMeta,
  ): Promise<void>;
  stackForGame(gameId: string): StackRow | null;
  rconTargetForGame(gameId: string): RconTargetJson | null;
  createBackup(id: string, reason: 'manual' | 'scheduled', meta: GameMeta): Promise<BackupSummary>;
  restoreBackup(
    id: string,
    backupId: string,
    meta: GameMeta,
  ): Promise<{ jobId: string; previousDataPath: string | null }>;
  deleteBackup(id: string, backupId: string, meta: GameMeta): Promise<void>;
  setBackupSettings(id: string, input: BackupSettingsRequest, meta: GameMeta): Promise<GameDetail>;
  startPlayerRefresh(): { stop(): void };
  startBackupSchedule(): { stop(): void };
};

export function toTemplateSummary(template: GameTemplate): TemplateSummary {
  return {
    id: template.id,
    name: template.name,
    blurb: template.blurb,
    vendor: template.vendor,
    docsUrl: template.docsUrl,
    icon: template.icon,
    image: template.image,
    memory: { ...template.memory },
    ports: template.ports.map((port) => ({ ...port })),
    answers: template.answers.map((answer) => ({ ...answer })) as TemplateSummary['answers'],
    configFiles: template.configFiles.map((file) => ({
      path: file.path,
      format: file.format,
      restartRequired: file.restartRequired,
    })),
    notes: [...template.notes],
    firstStartSeconds: template.firstStartSeconds,
    consoleMode: template.console.mode,
    install: template.install,
  };
}

const PLAYER_CACHE_MS = 30_000;
const CAPACITY_TTL_MS = 60_000;
const COMMANDS_PER_MINUTE = 60;

/**
 * Host port of a template port, the same number the compose generator
 * publishes: the first port gets the chosen game port, each next one +1.
 */
export function hostPortOf(template: GameTemplate, gamePort: number, name: string): number | null {
  return hostPorts(template, gamePort)[name] ?? null;
}

/** The env variable that holds the console password, when the console needs one. */
export function consolePasswordKey(template: GameTemplate): string | null {
  const console_ = template.console;
  return console_.mode === 'rcon' && console_.transport === 'socket'
    ? (console_.passwordEnv ?? null)
    : null;
}

/** The env variable's value as a stack `.env` file. */
function envFileText(secrets: Record<string, string>): string | undefined {
  const lines = Object.entries(secrets).map(([key, value]) => `${key}=${value}`);
  return lines.length === 0 ? undefined : `${lines.join('\n')}\n`;
}

/**
 * Players read from the log are a best guess: the count line the server
 * prints itself is trusted most, otherwise joins minus leaves in the tail.
 * Every result is marked `estimated`, so the UI never shows it as exact.
 */
export function playersFromLog(
  lines: string[],
  players: { countRegex?: string; joinRegex?: string; leaveRegex?: string },
): PlayerCount {
  const unknown: PlayerCount = {
    online: null,
    max: null,
    names: null,
    estimated: true,
    unknownReason: 'The server has not reported players yet.',
  };
  try {
    if (players.countRegex) {
      const count = new RegExp(players.countRegex);
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        const match = count.exec(lines[index] ?? '');
        if (match) {
          return {
            online: Math.max(0, Number(match[1])),
            max: null,
            names: null,
            estimated: true,
          };
        }
      }
    }
    if (players.joinRegex && players.leaveRegex) {
      const joined = new RegExp(players.joinRegex);
      const left = new RegExp(players.leaveRegex);
      let online = 0;
      let seen = false;
      for (const line of lines) {
        if (joined.test(line)) {
          online += 1;
          seen = true;
        } else if (left.test(line)) {
          online = Math.max(0, online - 1);
          seen = true;
        }
      }
      if (seen) return { online, max: null, names: null, estimated: true };
    }
  } catch {
    // A template with a broken expression is a template bug; no number is
    // better than a wrong one.
  }
  return unknown;
}

/** Whether a game's daily backup is due: its hour, and not already run today. */
export function scheduledBackupDue(input: {
  hour: number;
  backupHour: number;
  lastScheduledAt: number | null;
  now: number;
}): boolean {
  if (input.hour !== input.backupHour) return false;
  if (input.lastScheduledAt === null) return true;
  // The hour window stays open for an hour, so "not in the last 20" means
  // once a day without needing a calendar.
  return input.now - input.lastScheduledAt >= 20 * 60 * 60 * 1000;
}

export function createGameService(options: {
  db: AppDatabase;
  secretKey: Buffer;
  templates: GameTemplate[];
  stacks: StackService;
  stacksDir: string;
  agent: AgentClient;
  hostId: string;
  events: EventBus;
  now?: () => number;
  commandLimit?: number;
}): GameService {
  const { db, templates, stacks, agent, hostId, events } = options;
  const now = options.now ?? Date.now;
  const busy = new Set<string>();
  const playerCache = new Map<string, { at: number; value: PlayerCount }>();
  const commandLimiter = createWindowLimiter({
    limit: options.commandLimit ?? COMMANDS_PER_MINUTE,
  });
  let capacity: { value: HostCapacity | null; at: number } | null = null;

  function templateOf(id: string): GameTemplate {
    const template = templates.find((entry) => entry.id === id);
    if (!template) throw new GameInvalid(`The game "${id}" is not offered here any more.`);
    return template;
  }

  function row(id: string): GameRow {
    const found = db.select().from(games).where(eq(games.id, id)).get();
    if (!found) throw new GameNotFound();
    return found;
  }

  function stackOf(game: GameRow): StackRow {
    const stack = db.select().from(stacksTable).where(eq(stacksTable.id, game.stackId)).get();
    if (!stack) throw new GameInvalid('The folder for this game is missing.');
    return stack;
  }

  function limitsOf(game: GameRow): GameLimits {
    try {
      const parsed = JSON.parse(game.limitsJson ?? '{}') as Partial<GameLimits>;
      if (typeof parsed.cpus === 'number' && typeof parsed.memoryMb === 'number') {
        return { cpus: parsed.cpus, memoryMb: parsed.memoryMb };
      }
    } catch {
      // A broken row falls back to the template default.
    }
    return { cpus: 1, memoryMb: templateOf(game.templateId).memory.defaultMb };
  }

  function settingsOf(game: GameRow): Record<string, string | number | boolean> {
    try {
      return JSON.parse(game.settings) as Record<string, string | number | boolean>;
    } catch {
      return {};
    }
  }

  /** The generator speaks of templates; the person needs a sentence. */
  function render<T>(run: () => T): T {
    try {
      return run();
    } catch (error) {
      if (error instanceof TemplateRejectedError) throw new GameInvalid(error.message);
      throw error;
    }
  }

  /** The stack service's port refusal, in the words a game page shows. */
  async function portsFree<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof PortInUseError) throw new GameInvalid(error.message);
      throw error;
    }
  }

  /** What this machine has, so a limit can be refused in plain words. */
  async function hostCapacity(): Promise<HostCapacity | null> {
    if (capacity && now() - capacity.at < CAPACITY_TTL_MS) return capacity.value;
    const value = await agent
      .hostInfo()
      .then((info) => ({ cores: info.cores, memTotal: info.memTotal }))
      .catch(() => null);
    capacity = { value, at: now() };
    return value;
  }

  /** The compose file for a game, or a refusal. Secrets stay out of it. */
  function composeFor(
    template: GameTemplate,
    input: {
      slug: string;
      answers: GameAnswers;
      limits: GameLimits;
      secrets: Record<string, string>;
      gamePort?: number | null;
    },
  ): string {
    return render(
      () =>
        generateGame({
          template,
          slug: input.slug,
          answers: input.answers,
          limits: input.limits,
          secrets: input.secrets,
          gamePort: input.gamePort ?? template.ports[0]?.container ?? 25565,
        }).compose,
    );
  }

  /** The container compose created for this game's stack. */
  function containerFor(
    game: GameRow,
  ): { id: string; state: string; startedAt: number | null } | null {
    const stack = stackOf(game);
    const expected = `hearth-${stack.name}`;
    const app = db
      .select()
      .from(apps)
      .where(and(eq(apps.stackId, stack.id), eq(apps.name, expected)))
      .get();
    if (!app) return null;
    return { id: app.id, state: app.state, startedAt: app.startedAt };
  }

  function stateOf(game: GameRow): GameSummary['state'] {
    const container = containerFor(game);
    if (!container) return 'stopped';
    if (container.state === 'running') return 'running';
    if (container.state === 'restarting') return 'starting';
    return 'stopped';
  }

  function summaryOf(game: GameRow): GameSummary {
    const template = templateOf(game.templateId);
    const container = containerFor(game);
    return {
      id: game.id,
      hostId: game.hostId,
      stackId: game.stackId,
      templateId: game.templateId,
      name: game.displayName,
      icon: template.icon,
      state: stateOf(game),
      appState: container?.state ?? null,
      consoleMode: game.consoleMode as GameSummary['consoleMode'],
      gamePort: game.gamePort,
      limits: limitsOf(game),
      players: playerCache.get(game.id)?.value ?? null,
      usage: null,
      startedAt: container?.startedAt ?? null,
    };
  }

  /**
   * RCON reaches the game through a loopback-only published port, never a
   * port on the LAN and never the container's bridge IP (which core cannot
   * know from another machine). The password is decrypted here, per request.
   */
  function rconTarget(game: GameRow): RconTargetJson {
    const template = templateOf(game.templateId);
    if (template.console.transport === 'exec') {
      const container = containerFor(game);
      if (!container) throw new GameInvalid('Start the server before using the console.');
      const args = template.console.exec ?? ['rcon'];
      return { transport: 'exec', containerId: container.id, args };
    }
    if (!game.rconSecret || game.rconPort === null) {
      throw new GameInvalid('This game has no console configured.');
    }
    let password: string;
    try {
      password = decryptSecret(options.secretKey, game.rconSecret);
    } catch {
      throw new GameInvalid(
        'Hearth cannot read the console password for this server: it was saved under a ' +
          'different secret key. The server still runs; only its console is closed.',
      );
    }
    return {
      transport: 'socket',
      host: game.rconHost ?? '127.0.0.1',
      port: game.rconPort,
      password,
    };
  }

  function uniqueSlug(displayName: string, templateId: string): string {
    const base =
      displayName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40) || templateId;
    let slug = `game-${base}`;
    let suffix = 1;
    while (
      db.select().from(stacksTable).where(eq(stacksTable.name, slug)).get() ||
      existsSync(join(options.stacksDir, slug))
    ) {
      suffix += 1;
      slug = `game-${base}-${suffix}`;
    }
    return slug;
  }

  /** The running container, or a refusal: every console action needs one. */
  function runningContainer(game: GameRow): { id: string } {
    const container = containerFor(game);
    if (!container || container.state !== 'running') {
      throw new GameInvalid('Start the server before using the console.');
    }
    return container;
  }

  async function withBusy<T>(id: string, run: () => Promise<T>): Promise<T> {
    if (busy.has(id)) throw new GameBusy();
    busy.add(id);
    try {
      return await run();
    } finally {
      busy.delete(id);
    }
  }

  /** The word after the prompt, and never what follows it: the audit log holds no arguments. */
  function verbOf(command: string): string {
    return (command.trim().split(/\s+/)[0] ?? '').slice(0, 40);
  }

  /** Stop and restart begin with a save: the game gets its shutdown command, then Docker stops it. */
  async function saveFirst(game: GameRow, graceful: NonNullable<GameTemplate['gracefulStop']>) {
    const container = containerFor(game);
    if (!container || container.state !== 'running') return;
    for (const command of graceful.commands) {
      try {
        if (game.consoleMode === 'stdin') {
          await agent.sendConsoleInput(container.id, `${command}\n`);
        } else if (game.consoleMode === 'rcon') {
          await agent.gameRcon(game.id, command, rconTarget(game));
        }
      } catch {
        // A game that cannot answer is stopped anyway; docker stop waits.
      }
    }
    if (graceful.waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, graceful.waitMs));
    }
  }

  /** Best effort: a command that cannot reach the game must not stop a backup. */
  async function consoleCommands(game: GameRow, commands: string[]): Promise<void> {
    const container = containerFor(game);
    if (!container || container.state !== 'running') return;
    for (const command of commands) {
      try {
        if (game.consoleMode === 'stdin') {
          await agent.sendConsoleInput(container.id, `${command}\n`);
        } else if (game.consoleMode === 'rcon') {
          await agent.gameRcon(game.id, command, rconTarget(game));
        }
      } catch {
        // The archive still happens; the game was simply not able to pause.
      }
    }
  }

  function backupOf(gameId: string, backupId: string): typeof backups.$inferSelect {
    const found = db
      .select()
      .from(backups)
      .where(and(eq(backups.gameId, gameId), eq(backups.id, backupId)))
      .get();
    if (!found) throw new GameInvalid('That backup is not here any more.');
    return found;
  }

  const service: GameService = {
    templates() {
      return templates.map(toTemplateSummary);
    },

    async list() {
      return db.select().from(games).where(eq(games.hostId, hostId)).all().map(summaryOf);
    },

    find(id) {
      return summaryOf(row(id));
    },

    async detail(id) {
      const game = row(id);
      const template = templateOf(game.templateId);
      const ports = hostPorts(template, game.gamePort ?? template.ports[0]?.container ?? 25565);
      // What the server is using right now against its cap. A stopped game
      // has no current usage, so this stays null rather than showing history.
      const container = containerFor(game);
      let usage: GameUsage | null = null;
      if (container && container.state === 'running') {
        try {
          const stat = await agent.appStats(container.id);
          usage = { cpuPct: stat.cpuPct, memUsed: stat.memUsed, memLimit: stat.memLimit };
        } catch {
          usage = null;
        }
      }
      return {
        ...summaryOf(game),
        usage,
        dataTarget: game.dataTarget,
        settings: settingsOf(game),
        configFiles: template.configFiles.map((file) => ({
          path: file.path,
          format: file.format,
          restartRequired: file.restartRequired,
        })),
        ports: template.ports.map((port) => ({
          name: port.name,
          container: port.container,
          protocol: port.protocol,
          host: port.loopback === true ? null : (ports[port.name] ?? null),
        })),
        backups: db
          .select()
          .from(backups)
          .where(eq(backups.gameId, game.id))
          .all()
          .map((backup) => ({
            id: backup.id,
            bytes: backup.bytes,
            reason: backup.reason,
            createdAt: backup.createdAt,
          })),
        autoBackup: game.autoBackup === 1,
        backupKeep: game.backupKeep,
        backupHour: game.backupHour,
      };
    },

    async create(input, meta) {
      const template = templateOf(input.templateId);
      if (!input.eulaAccepted) {
        throw new GameInvalid('You must accept the game maker’s licence before starting.');
      }
      const slug = uniqueSlug(input.displayName, template.id);
      const gamePort = input.gamePort ?? template.ports[0]?.container ?? 25565;
      const answers = input.answers ?? defaultAnswers(template);
      const host = await hostCapacity();
      const generated = render(() =>
        generateGame({ template, slug, answers, limits: input.limits, gamePort, host }),
      );

      // A secret travels in the stack's `.env` (mode 600), never in the
      // world-readable compose file, and the console port is the loopback
      // port the generator gave the template's console entry.
      const passwordKey = consolePasswordKey(template);
      const rconSecret = passwordKey ? (generated.secrets[passwordKey] ?? null) : null;
      const consolePort = template.ports.find((port) => port.container === template.console.port);
      const rconPort =
        rconSecret && consolePort ? (generated.ports[consolePort.name] ?? null) : null;

      const id = newId();
      // The folder is made without starting anything, so the data folder
      // exists before Docker mounts it (Docker would create it as root).
      const created = await portsFree(() =>
        stacks.create(
          {
            name: slug,
            compose: generated.compose,
            env: envFileText(generated.secrets),
            start: false,
          },
          meta,
        ),
      );
      const stackId = created.stack.id;
      try {
        const dataDir = join(created.stack.path, 'data');
        if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true, mode: 0o755 });
        for (const mount of template.mounts) {
          const mountDir = join(created.stack.path, mount.name);
          if (!existsSync(mountDir)) mkdirSync(mountDir, { recursive: true, mode: 0o755 });
        }
        for (const file of generated.files) {
          const target = join(dataDir, file.path);
          mkdirSync(dirname(target), { recursive: true });
          if (!existsSync(target)) writeFileSync(target, file.content, { mode: 0o644 });
        }
        if (template.dataOwner) {
          // Some images run as a fixed user. If Hearth is not allowed to give
          // the folder to it, say so now instead of letting the game crash-loop.
          try {
            chownSync(dataDir, template.dataOwner.uid, template.dataOwner.gid);
            for (const file of generated.files) {
              chownSync(join(dataDir, file.path), template.dataOwner.uid, template.dataOwner.gid);
            }
          } catch {
            throw new GameInvalid(
              `Cannot prepare the ${template.name} data folder (permission denied). ` +
                'Hearth runs as its own user and could not give the folder to the user the game runs as.',
            );
          }
        }
        const rowValues: GameRow = {
          id,
          hostId,
          stackId,
          appId: null,
          templateId: template.id,
          displayName: input.displayName,
          consoleMode: template.console.mode,
          rconTransport: template.console.transport ?? null,
          rconHost: rconPort === null ? null : '127.0.0.1',
          rconPort,
          rconSecret: rconSecret ? encryptSecret(options.secretKey, rconSecret) : null,
          dataTarget: template.dataTarget,
          gamePort,
          queryPort: null,
          limitsJson: JSON.stringify(generated.limits),
          settings: JSON.stringify(answers),
          autoBackup: 0,
          backupKeep: 3,
          backupHour: 3,
          createdAt: now(),
        };
        db.insert(games).values(rowValues).run();
        const job = await portsFree(() => stacks.action(stackId, 'up', meta));
        writeAudit(db, {
          userId: meta.userId,
          hostId,
          action: 'game.create',
          target: input.displayName,
          detail: { gameId: id, templateId: template.id, eulaAccepted: true },
          ip: meta.ip,
        });
        events.publish({ type: 'game.state', gameId: id, state: 'starting' });
        return { gameId: id, stackId, state: 'starting', jobId: job.id };
      } catch (error) {
        // Nothing half-made is left behind: no game row, and no stack folder
        // that the next scan would offer as a stack.
        db.delete(games).where(eq(games.id, id)).run();
        await stacks.remove(stackId, { deleteFiles: true }, meta).catch(() => undefined);
        throw error;
      }
    },

    async action(id, action, meta) {
      const game = row(id);
      return withBusy(id, async () => {
        const template = templateOf(game.templateId);
        const stack = stackOf(game);
        // Stop is a save, not a kill: the game gets its shutdown command and
        // a moment to finish writing, and only then SIGTERM. A restart gets
        // the same save, because Docker restarts by stopping first.
        const graceful = template.gracefulStop;
        if (action !== 'start' && graceful && graceful.commands.length > 0) {
          await saveFirst(game, graceful);
        }
        const verb = action === 'start' ? 'up' : action === 'stop' ? 'down' : 'restart';
        const job = await stacks.action(stack.id, verb, meta, action === 'stop' ? true : undefined);
        writeAudit(db, {
          userId: meta.userId,
          hostId,
          action: `game.${action}`,
          target: game.displayName,
          detail: { gameId: id },
          ip: meta.ip,
        });
        events.publish({
          type: 'game.state',
          gameId: id,
          state: action === 'stop' ? 'stopping' : 'starting',
        });
        return { jobId: job.id };
      });
    },

    async command(id, command, meta = {}) {
      const game = row(id);
      const decision = commandLimiter.hit(id);
      if (!decision.allowed) throw new GameRateLimited(decision.retryAfterSeconds);
      // Written before the command runs, so a refused or failed command is on record too.
      writeAudit(db, {
        userId: meta.userId,
        hostId,
        action: 'game.command',
        target: game.displayName,
        detail: { gameId: id, verb: verbOf(command) },
        ip: meta.ip,
      });
      if (game.consoleMode === 'log') {
        throw new GameConsoleReadOnly();
      }
      if (game.consoleMode === 'stdin') {
        const container = runningContainer(game);
        await agent.sendConsoleInput(container.id, `${command}\n`);
        return { output: null };
      }
      runningContainer(game);
      let output: string;
      try {
        output = await agent.gameRcon(game.id, command, rconTarget(game));
      } catch (error) {
        // The agent's RCON failure already reads as a sentence; it is a
        // "not ready yet" case, not an internal error.
        throw new GameConsoleUnavailable(error instanceof Error ? error.message : undefined);
      }
      return { output: output ? `${CONSOLE_REPLY_PREFIX}${output}` : null };
    },

    async players(id) {
      const game = row(id);
      const template = templateOf(game.templateId);
      const cached = playerCache.get(id);
      if (cached && now() - cached.at < PLAYER_CACHE_MS) return cached.value;
      if (template.players.method === 'none') {
        return {
          online: null,
          max: null,
          names: null,
          unknownReason: 'This game does not report players.',
        };
      }
      const container = containerFor(game);
      if (!container || container.state !== 'running') {
        return {
          online: null,
          max: null,
          names: null,
          unknownReason: 'The server is not running.',
        };
      }
      let value: PlayerCount = {
        online: null,
        max: null,
        names: null,
        unknownReason: 'The server did not answer yet.',
      };
      try {
        if (template.players.method === 'rcon' && template.players.command) {
          const output = await agent.gameRcon(game.id, template.players.command, rconTarget(game));
          if (template.players.regex) {
            const match = new RegExp(template.players.regex).exec(output ?? '');
            if (match) {
              value = {
                online: Number(match[1]),
                // A count-only game has no maximum and no names: say so
                // rather than showing an empty list as if everyone left.
                max: match[2] !== undefined ? Number(match[2]) : null,
                names:
                  match[3] !== undefined
                    ? (match[3] ?? '')
                        .split(',')
                        .map((name) => name.trim())
                        .filter(Boolean)
                    : null,
              };
            }
          }
        } else if (template.players.method === 'log') {
          const logs = await agent.appLogs(container.id, { tail: 500 });
          value = playersFromLog(
            logs.map((line) => line.text),
            template.players,
          );
        }
      } catch {
        // The next refresh tries again; the UI keeps the last known number.
      }
      playerCache.set(id, { at: now(), value });
      return value;
    },

    async setLimits(id, limits, confirmRunning, meta) {
      const game = row(id);
      return withBusy(id, async () => {
        const template = templateOf(game.templateId);
        const container = containerFor(game);
        if (container && container.state === 'running' && !confirmRunning) {
          throw new GameInvalid('Players will be disconnected. Confirm to change the limits.');
        }
        const stack = stackOf(game);
        const passwordKey = consolePasswordKey(template);
        const secrets: Record<string, string> = {};
        if (passwordKey && game.rconSecret) {
          // The password in `.env` stays as it is; the new file must keep naming it.
          try {
            secrets[passwordKey] = decryptSecret(options.secretKey, game.rconSecret);
          } catch {
            throw new GameInvalid(
              'Hearth cannot read the console password for this server: it was saved under a ' +
                'different secret key. Change the limits in the compose file instead.',
            );
          }
        }
        const answers = settingsOf(game);
        const gamePort = game.gamePort;
        // "Compose files are user files": one that was edited by hand is not
        // overwritten here. The file on disk is compared with what Hearth
        // itself would have written for the limits in force.
        const pristine = composeFor(template, {
          slug: stack.name,
          answers,
          limits: limitsOf(game),
          secrets,
          gamePort,
        });
        const onDisk = await stacks.detail(stack.id);
        if (onDisk.compose.replaceAll('\r\n', '\n') !== pristine) {
          throw new GameInvalid(
            'This server’s compose file was edited by hand, so Hearth will not overwrite it. ' +
              'Change the limits in the file itself instead.',
          );
        }
        const host = await hostCapacity();
        const applied = render(() =>
          generateGame({
            template,
            slug: stack.name,
            answers,
            limits,
            gamePort: gamePort ?? template.ports[0]?.container ?? 25565,
            secrets,
            host,
          }),
        );
        await stacks.update(stack.id, { compose: applied.compose }, meta);
        // The stored limits are the ones the generator wrote, rounded the same way.
        db.update(games)
          .set({ limitsJson: JSON.stringify(applied.limits) })
          .where(eq(games.id, id))
          .run();
        const job = await portsFree(() => stacks.action(stack.id, 'up', meta));
        writeAudit(db, {
          userId: meta.userId,
          hostId,
          action: 'game.limits',
          target: game.displayName,
          detail: { gameId: id, ...applied.limits },
          ip: meta.ip,
        });
        return { jobId: job.id };
      });
    },

    async remove(id, input, meta) {
      const game = row(id);
      if (!input.confirm || input.confirmText !== game.displayName) {
        throw new GameInvalid('Type the server name exactly to confirm.');
      }
      return withBusy(id, async () => {
        const stack = stackOf(game);
        // The compose file goes too: with it still there the next scan would
        // offer this folder as a stack again. The data folder is never deleted.
        await stacks.remove(stack.id, { deleteFiles: true }, meta);
        db.delete(backups).where(eq(backups.gameId, id)).run();
        db.delete(games).where(eq(games.id, id)).run();
        if (input.deleteData) {
          // Still not a delete: the data is moved aside so it can be found.
          const dataDir = join(stack.path, 'data');
          if (existsSync(dataDir)) renameSync(dataDir, `${dataDir}.deleted-${now()}`);
        }
        writeAudit(db, {
          userId: meta.userId,
          hostId,
          action: 'game.remove',
          target: game.displayName,
          detail: { gameId: id, deleteData: input.deleteData },
          ip: meta.ip,
        });
      });
    },

    async createBackup(id, reason, meta) {
      const game = row(id);
      return withBusy(id, async () => {
        const template = templateOf(game.templateId);
        // Pause the world's saving while tar reads it, then let it save again.
        await consoleCommands(game, template.backup.before);
        let created: { path: string; bytes: number };
        try {
          created = await agent.backupCreate(id);
        } finally {
          await consoleCommands(game, template.backup.after);
        }
        const backupId = newId();
        const createdAt = now();
        db.insert(backups)
          .values({
            id: backupId,
            gameId: id,
            path: created.path,
            bytes: created.bytes,
            reason,
            createdAt,
          })
          .run();
        // Retention removes archives; their rows go with them. A pre-restore
        // folder is not an archive and is never pruned.
        const removed = await agent.backupPrune(id, game.backupKeep).catch(() => []);
        if (removed.length > 0) {
          db.delete(backups).where(inArray(backups.path, removed)).run();
        }
        writeAudit(db, {
          userId: meta.userId,
          hostId,
          action: 'game.backup',
          target: game.displayName,
          detail: { gameId: id, backupId, bytes: created.bytes, reason },
          ip: meta.ip,
        });
        return { id: backupId, bytes: created.bytes, reason, createdAt };
      });
    },

    async restoreBackup(id, backupId, meta) {
      const game = row(id);
      return withBusy(id, async () => {
        const backup = backupOf(id, backupId);
        const template = templateOf(game.templateId);
        const stack = stackOf(game);
        const container = containerFor(game);
        if (container && container.state === 'running') {
          await saveFirst(game, template.gracefulStop ?? { commands: [], waitMs: 0 });
          // Waits for the server to be down: the archive must not be unpacked
          // under a running world.
          await stacks.actionNow(stack.id, 'down', meta);
        }
        const restored = await agent.backupRestore(id, backup.path);
        const job = await stacks.action(stack.id, 'up', meta);
        writeAudit(db, {
          userId: meta.userId,
          hostId,
          action: 'game.restore',
          target: game.displayName,
          detail: {
            gameId: id,
            backupId,
            previousDataPath: restored.previousDataPath,
          },
          ip: meta.ip,
        });
        events.publish({ type: 'game.state', gameId: id, state: 'starting' });
        return { jobId: job.id, previousDataPath: restored.previousDataPath };
      });
    },

    async deleteBackup(id, backupId, meta) {
      const game = row(id);
      return withBusy(id, async () => {
        const backup = backupOf(id, backupId);
        await agent.backupDelete(id, backup.path);
        db.delete(backups).where(eq(backups.id, backupId)).run();
        writeAudit(db, {
          userId: meta.userId,
          hostId,
          action: 'game.backup.delete',
          target: game.displayName,
          detail: { gameId: id, backupId },
          ip: meta.ip,
        });
      });
    },

    async setBackupSettings(id, input, meta) {
      const game = row(id);
      db.update(games)
        .set({
          ...(input.autoBackup !== undefined ? { autoBackup: input.autoBackup ? 1 : 0 } : {}),
          ...(input.backupKeep !== undefined ? { backupKeep: input.backupKeep } : {}),
          ...(input.backupHour !== undefined ? { backupHour: input.backupHour } : {}),
        })
        .where(eq(games.id, id))
        .run();
      writeAudit(db, {
        userId: meta.userId,
        hostId,
        action: 'game.backup.settings',
        target: game.displayName,
        detail: { gameId: id, ...input },
        ip: meta.ip,
      });
      return service.detail(id);
    },

    stackForGame(gameId) {
      const game = db.select().from(games).where(eq(games.id, gameId)).get();
      if (!game) return null;
      return db.select().from(stacksTable).where(eq(stacksTable.id, game.stackId)).get() ?? null;
    },

    rconTargetForGame(gameId) {
      const game = db.select().from(games).where(eq(games.id, gameId)).get();
      if (!game) return null;
      try {
        return rconTarget(game);
      } catch {
        return null;
      }
    },

    startPlayerRefresh() {
      const timer = setInterval(() => {
        void (async () => {
          for (const game of db.select().from(games).where(eq(games.hostId, hostId)).all()) {
            try {
              const value = await service.players(game.id);
              events.publish({
                type: 'game.state',
                gameId: game.id,
                state: stateOf(game),
                players: value.online ?? undefined,
              });
            } catch {
              // One unreachable game must not stop the others.
            }
          }
        })();
      }, PLAYER_CACHE_MS * 4);
      timer.unref();
      return { stop: () => clearInterval(timer) };
    },

    startBackupSchedule() {
      const timer = setInterval(() => {
        void (async () => {
          const hour = new Date(now()).getHours();
          const due = db
            .select()
            .from(games)
            .where(and(eq(games.hostId, hostId), eq(games.autoBackup, 1)))
            .all()
            .filter((game) => game.backupHour === hour);
          for (const game of due) {
            const last = db
              .select()
              .from(backups)
              .where(and(eq(backups.gameId, game.id), eq(backups.reason, 'scheduled')))
              .orderBy(desc(backups.createdAt))
              .get();
            // Once a day: the hour window runs for an hour, and the last
            // scheduled archive is the evidence that today already ran.
            if (
              !scheduledBackupDue({
                hour,
                backupHour: game.backupHour,
                lastScheduledAt: last?.createdAt ?? null,
                now: now(),
              })
            ) {
              continue;
            }
            await service.createBackup(game.id, 'scheduled', {}).catch(() => undefined);
          }
        })();
      }, 60_000);
      timer.unref();
      return { stop: () => clearInterval(timer) };
    },
  };

  return service;
}
