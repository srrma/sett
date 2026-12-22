import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { eq } from 'drizzle-orm';
import { parseDocument, visit } from 'yaml';

import { resolveForWrite, resolveInScope, validateRelPath } from '@hearth/agent/fs';
import type { ComposeResult, ComposeRunner, ComposeSpec } from '@hearth/agent/docker';
import {
  stackNameSchema,
  type Job,
  type PortUse,
  type StackDetail,
  type StackLogLine,
  type StackLogs,
  type StackSource,
  type StackSummary,
} from '@hearth/shared';

import type { AppDatabase } from '../db/index.js';
import { apps, stacks } from '../db/schema.js';
import { newId } from '../ids.js';
import type { AgentClient } from '../transport/types.js';
import { writeAudit } from './audit-service.js';
import type { JobService } from './job-service.js';

type StackRow = typeof stacks.$inferSelect;

export type StackAction = 'up' | 'down' | 'restart' | 'pull' | 'update';

export type StackMeta = { userId?: string; ip?: string };

export type StackService = {
  list(): Promise<StackSummary[]>;
  find(id: string): StackSummary;
  detail(id: string): Promise<StackDetail>;
  create(
    input: { name: string; compose: string; env?: string; start?: boolean },
    meta: StackMeta,
  ): Promise<{ stack: StackDetail; jobId: string | null }>;
  update(
    id: string,
    input: { compose?: string; env?: string },
    meta: StackMeta,
  ): Promise<StackDetail>;
  adopt(id: string, meta: StackMeta): Promise<StackDetail>;
  action(id: string, action: StackAction, meta: StackMeta, confirm?: boolean): Promise<Job>;
  /** The same compose action, but waits for it: a restore must not unpack over a running server. */
  actionNow(id: string, action: StackAction, meta: StackMeta): Promise<void>;
  /** Pull and recreate one service, for the app page's update button. */
  updateService(id: string, service: string, meta: StackMeta): Promise<Job>;
  remove(id: string, input: { deleteFiles: boolean }, meta: StackMeta): Promise<void>;
  logs(id: string, tail: number): Promise<StackLogs>;
};

export class StackNotFound extends Error {
  constructor(message = 'Hearth does not know that stack. It may have been removed.') {
    super(message);
    this.name = 'StackNotFound';
  }
}

export class StackBusy extends Error {
  constructor(message = 'That stack is already doing something. Wait a moment.') {
    super(message);
    this.name = 'StackBusy';
  }
}

export class StackExists extends Error {
  constructor(message = 'A stack with that name already exists.') {
    super(message);
    this.name = 'StackExists';
  }
}

export class StackReadonly extends Error {
  constructor(message = 'Adopt this stack before editing it.') {
    super(message);
    this.name = 'StackReadonly';
  }
}

export class StackInvalid extends Error {
  readonly detail?: string;
  constructor(message = 'The compose file is not valid.', detail?: string) {
    super(message);
    this.name = 'StackInvalid';
    this.detail = detail;
  }
}

export class StackUnavailable extends Error {
  readonly detail?: string;
  constructor(message = 'Docker is not answering on this machine.', detail?: string) {
    super(message);
    this.name = 'StackUnavailable';
    this.detail = detail;
  }
}

export class StackRateLimited extends Error {
  readonly retryAfterSeconds: number;
  constructor(retryAfterSeconds: number) {
    super('Too many deploys just now. Wait a minute and try again.');
    this.name = 'StackRateLimited';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class PortInUseError extends Error {
  readonly port: number;
  readonly protocol: 'tcp' | 'udp';
  readonly usedBy: string | null;
  constructor(port: number, protocol: 'tcp' | 'udp', usedBy: string | null) {
    super(
      usedBy
        ? `Port ${port} is already used by ${usedBy}. Pick another port or stop that app first.`
        : `Port ${port} is already used by another program on this machine. Pick another port first.`,
    );
    this.name = 'PortInUseError';
    this.port = port;
    this.protocol = protocol;
    this.usedBy = usedBy;
  }
}

const COMPOSE_NAMES = ['compose.yaml', 'compose.yml', 'docker-compose.yml'];
const MASK = '••••';
const MAX_TAIL = 5000;
/**
 * Compose gets minutes, not seconds. `up` pulls an image it does not have
 * yet (a game image is hundreds of megabytes), `down` and `restart` wait out
 * a stop grace period of up to ten minutes, and a kill in the middle of
 * either leaves the stack half-done.
 */
const COMPOSE_TIMEOUT_MS = 10 * 60_000;
const COMPOSE_PULL_TIMEOUT_MS = 30 * 60_000;

export type PublishedPort = { port: number; proto: 'tcp' | 'udp' };

/** Published host ports from a compose document, in both short and long syntax. */
export function parsePublishedPorts(composeText: string): PublishedPort[] {
  let doc: ReturnType<typeof parseDocument>;
  try {
    doc = parseDocument(composeText);
  } catch (error) {
    throw new StackInvalid(
      'The compose file could not be read. Check the indentation and punctuation.',
      error instanceof Error ? error.message : String(error),
    );
  }
  if (doc.errors.length > 0) {
    throw new StackInvalid(
      'The compose file could not be read. Check the indentation and punctuation.',
      doc.errors[0]?.message,
    );
  }
  visit(doc, {
    Node(_key, node) {
      const tag = (node as { tag?: unknown }).tag;
      if (
        typeof tag === 'string' &&
        tag.startsWith('!') &&
        tag !== '!reset' &&
        tag !== '!override'
      ) {
        throw new StackInvalid(
          'The compose file uses a custom tag Hearth does not allow.',
          `unsupported tag ${tag} on line ${(node as { range?: [number, number, number] }).range?.[0] ?? 0}`,
        );
      }
    },
  });

  const values = doc.toJS() as unknown;
  if (!values || typeof values !== 'object') return [];
  const services = (values as { services?: unknown }).services;
  if (!services || typeof services !== 'object') return [];

  const ports = new Map<string, PublishedPort>();
  for (const service of Object.values(services as Record<string, unknown>)) {
    if (!service || typeof service !== 'object') continue;
    const rawPorts = (service as { ports?: unknown }).ports;
    if (!Array.isArray(rawPorts)) continue;
    for (const entry of rawPorts) {
      for (const parsed of portsFromEntry(entry)) {
        ports.set(`${parsed.proto}:${parsed.port}`, parsed);
      }
    }
  }
  return [...ports.values()].sort((a, b) => a.port - b.port);
}

function portsFromEntry(entry: unknown): PublishedPort[] {
  if (typeof entry === 'object' && entry !== null) {
    const record = entry as { published?: unknown; protocol?: unknown };
    const proto = normalizeProto(record.protocol);
    const published = record.published;
    if (typeof published === 'number' && Number.isInteger(published)) {
      return validPort(published) ? [{ port: published, proto }] : [];
    }
    if (typeof published === 'string') return expandPublished(published, proto);
    return [];
  }
  if (typeof entry === 'number') return [];
  if (typeof entry !== 'string') return [];
  let text = entry.trim();
  const slash = text.lastIndexOf('/');
  let proto: 'tcp' | 'udp' = 'tcp';
  if (slash >= 0) {
    proto = normalizeProto(text.slice(slash + 1));
    text = text.slice(0, slash);
  }
  // IPv6 host addresses are bracketed: [::1]:8080:80.
  const parts = text.split(':');
  if (parts.length < 2) return [];
  const hostPart = parts[parts.length - 2] ?? '';
  return expandPublished(hostPart, proto);
}

function normalizeProto(value: unknown): 'tcp' | 'udp' {
  return typeof value === 'string' && value.toLowerCase() === 'udp' ? 'udp' : 'tcp';
}

function expandPublished(value: string, proto: 'tcp' | 'udp'): PublishedPort[] {
  const trimmed = value.trim();
  const range = /^(\d+)(?:-(\d+))?$/.exec(trimmed);
  if (!range?.[1]) return [];
  const start = Number(range[1]);
  const end = range[2] ? Number(range[2]) : start;
  if (!Number.isInteger(start) || !Number.isInteger(end) || end < start || end - start > 256) {
    return [];
  }
  const result: PublishedPort[] = [];
  for (let port = start; port <= end; port += 1) {
    if (validPort(port)) result.push({ port, proto });
  }
  return result;
}

function validPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function maskEnv(raw: string): string {
  return raw
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || !line.includes('=')) return line;
      const index = line.indexOf('=');
      return `${line.slice(0, index)}=${MASK}`;
    })
    .join('\n');
}

/** A masked value sent back from the editor means "keep what is stored". */
export function mergeMaskedEnv(oldRaw: string | null, nextRaw: string): string {
  const oldByKey = new Map<string, string>();
  for (const line of (oldRaw ?? '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || !line.includes('=')) continue;
    const index = line.indexOf('=');
    oldByKey.set(line.slice(0, index).trim(), line);
  }
  return nextRaw
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || !line.includes('=')) return line;
      const index = line.indexOf('=');
      const key = line.slice(0, index).trim();
      const value = line.slice(index + 1).trim();
      if (value === MASK || value === `"${MASK}"` || value === `'${MASK}'`) {
        return oldByKey.get(key) ?? line;
      }
      return line;
    })
    .join('\n');
}

export function createStackService(options: {
  db: AppDatabase;
  agent: AgentClient;
  hostId: string;
  stacksDir: string;
  compose: ComposeRunner;
  jobs: JobService;
  onChanged?: () => Promise<void> | void;
  deployLimit?: number;
  deployWindowMs?: number;
  now?: () => number;
}): StackService {
  const { db, agent, hostId, stacksDir, compose, jobs } = options;
  const now = options.now ?? Date.now;
  const busy = new Set<string>();
  const deployTimes: number[] = [];
  const deployLimit = options.deployLimit ?? 3;
  const deployWindowMs = options.deployWindowMs ?? 60_000;

  function acquire(name: string): () => void {
    const key = `${hostId}:${name}`;
    if (busy.has(key)) throw new StackBusy();
    busy.add(key);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      busy.delete(key);
    };
  }

  function assertDeployAllowed(): void {
    const current = now();
    while (deployTimes.length > 0 && current - (deployTimes[0] ?? 0) >= deployWindowMs) {
      deployTimes.shift();
    }
    if (deployTimes.length >= deployLimit) {
      const oldest = deployTimes[0] ?? current;
      throw new StackRateLimited(
        Math.max(1, Math.ceil((deployWindowMs - (current - oldest)) / 1000)),
      );
    }
  }

  function recordDeploy(): void {
    assertDeployAllowed();
    deployTimes.push(now());
  }

  function root(): string {
    mkdirSync(stacksDir, { recursive: true, mode: 0o755 });
    return realpathSync(stacksDir);
  }

  function rows(): StackRow[] {
    return db.select().from(stacks).where(eq(stacks.hostId, hostId)).all();
  }

  function requireRow(id: string): StackRow {
    const row = db.select().from(stacks).where(eq(stacks.id, id)).get();
    if (!row) throw new StackNotFound();
    return row;
  }

  function reconcileFromDisk(): void {
    let rootDir: string;
    let entries;
    try {
      rootDir = root();
      entries = readdirSync(rootDir, { withFileTypes: true });
    } catch {
      return;
    }
    if (!entries) return;
    const existing = new Map(rows().map((row) => [row.name, row]));
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!stackNameSchema.safeParse(entry.name).success) continue;
      const dir = join(rootDir, entry.name);
      let real: string;
      try {
        real = realpathSync(dir);
      } catch {
        continue;
      }
      if (real !== dir) continue;
      const composeName = COMPOSE_NAMES.find((name) => existsSync(join(dir, name)));
      if (!composeName) continue;
      if (existing.has(entry.name)) continue;
      const timestamp = now();
      const row: StackRow = {
        id: newId(),
        hostId,
        name: entry.name,
        path: dir,
        composeFile: composeName,
        envFile: existsSync(join(dir, '.env')) ? '.env' : null,
        source: 'hearth',
        managed: 1,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      db.insert(stacks).values(row).run();
      existing.set(row.name, row);
    }
  }

  function actualComposeName(row: StackRow): string {
    if (row.composeFile && safeExists(join(row.path, row.composeFile))) return row.composeFile;
    for (const name of COMPOSE_NAMES) {
      if (safeExists(join(row.path, name))) return name;
    }
    return row.composeFile || 'compose.yaml';
  }

  function safeExists(path: string): boolean {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  }

  function isDirectory(path: string): boolean {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  }

  function readStackText(row: StackRow, filename: string): string | null {
    if (!filename) return null;
    try {
      if (!statSync(row.path).isDirectory()) return null;
      validateRelPath(filename);
      const realRoot = realpathSync(row.path);
      const real = resolveInScope(realRoot, filename);
      return readFileSync(real, 'utf8');
    } catch {
      return null;
    }
  }

  function composeSpec(row: StackRow, override?: Partial<ComposeSpec>): ComposeSpec {
    const composeName = actualComposeName(row);
    const composeFile = join(row.path, composeName);
    const envFile = safeExists(join(row.path, '.env')) ? join(row.path, '.env') : null;
    return {
      stackName: row.name,
      stackDir: row.path,
      composeFile,
      envFile,
      ...override,
    };
  }

  function stackApps(stackId: string) {
    return db.select().from(apps).where(eq(apps.stackId, stackId)).all();
  }

  function serviceName(row: typeof apps.$inferSelect): string {
    const labels = parseJson<Record<string, string>>(row.labelsJson, {});
    return labels['com.docker.compose.service'] ?? row.name;
  }

  function toSummary(row: StackRow): StackSummary {
    const children = stackApps(row.id);
    const services = new Map<
      string,
      {
        name: string;
        appId: string | null;
        state: StackSummary['services'][number]['state'];
        image: string | null;
      }
    >();
    let running = 0;
    for (const app of children) {
      if (app.state === 'running') running += 1;
      const name = serviceName(app);
      const state = app.state as StackSummary['services'][number]['state'];
      if (!services.has(name)) {
        services.set(name, { name, appId: app.id, state, image: app.image });
      } else if (state === 'running') {
        const current = services.get(name);
        if (current) {
          current.state = state;
          current.appId = app.id;
          current.image = app.image;
        }
      }
    }
    return {
      id: row.id,
      hostId: row.hostId,
      name: row.name,
      path: row.path,
      composeFile: row.composeFile,
      source: row.source as StackSource,
      managed: row.managed === 1,
      editable: row.managed === 1,
      services: [...services.values()],
      running,
      total: children.length,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  function toDetail(row: StackRow): StackDetail {
    const summary = toSummary(row);
    const composeText = readStackText(row, actualComposeName(row)) ?? '';
    const rawEnv = readStackText(row, '.env');
    return {
      ...summary,
      compose: composeText,
      env: rawEnv === null ? null : maskEnv(rawEnv),
    };
  }

  function audit(
    action: string,
    target: string,
    meta: StackMeta,
    detail?: Record<string, unknown>,
  ): void {
    writeAudit(db, {
      userId: meta.userId,
      hostId,
      action,
      target,
      detail,
      ip: meta.ip,
    });
  }

  async function usedPorts(): Promise<
    Map<string, { port: number; proto: string; usedBy: string | null }>
  > {
    const used = new Map<string, { port: number; proto: string; usedBy: string | null }>();
    try {
      const listening: PortUse[] = await agent.listeningPorts();
      for (const entry of listening) {
        used.set(`${entry.proto}:${entry.port}`, {
          port: entry.port,
          proto: entry.proto,
          usedBy: null,
        });
      }
    } catch {
      // Without procfs only published container ports are visible.
    }
    try {
      for (const app of await agent.listApps()) {
        for (const port of app.ports) {
          if (port.publicPort === null) continue;
          used.set(`${port.type}:${port.publicPort}`, {
            port: port.publicPort,
            proto: port.type,
            usedBy: `${app.name} (app)`,
          });
        }
      }
    } catch {
      // Docker being down is reported by compose later.
    }
    return used;
  }

  async function checkPorts(ports: PublishedPort[], stackName: string): Promise<void> {
    if (ports.length === 0) return;
    const ownPorts = new Set<string>();
    try {
      for (const app of await agent.listApps()) {
        if (app.labels['com.docker.compose.project'] !== stackName) continue;
        for (const port of app.ports) {
          if (port.publicPort !== null) ownPorts.add(`${port.type}:${port.publicPort}`);
        }
      }
    } catch {
      // Docker being down is reported by compose later.
    }
    const used = await usedPorts();
    for (const wanted of ports) {
      const key = `${wanted.proto}:${wanted.port}`;
      if (ownPorts.has(key)) continue;
      const found = used.get(key);
      if (!found) continue;
      throw new PortInUseError(wanted.port, wanted.proto, found.usedBy);
    }
  }

  async function runCompose(
    row: StackRow,
    action: StackAction | 'deploy',
    ctx: { line(text: string): void; progress(value: number): void },
  ): Promise<void> {
    const spec = composeSpec(row);
    if (!safeExists(spec.composeFile)) {
      throw new StackInvalid('The compose file could not be found in this stack folder.');
    }
    const run = async (verb: string[], timeoutMs: number): Promise<ComposeResult> => {
      const result = await compose.run(
        {
          ...spec,
          timeoutMs,
          onOutput: (line) => ctx.line(line),
        },
        verb,
        timeoutMs,
      );
      if (!result.ok) {
        if (result.output) ctx.line(result.output);
        if (result.error) ctx.line(result.error);
        throw new StackInvalid(
          result.timedOut
            ? `The stack did not finish ${actionLabel(action)} because Docker took too long.`
            : `The stack could not finish ${actionLabel(action)}. Open the log for the details.`,
          result.output || result.error,
        );
      }
      return result;
    };

    ctx.progress(0.05);
    if (action === 'deploy' || action === 'up') {
      await run(['up', '-d'], COMPOSE_TIMEOUT_MS);
      ctx.progress(0.95);
    } else if (action === 'down') {
      await run(['down', '--remove-orphans'], COMPOSE_TIMEOUT_MS);
      ctx.progress(0.95);
    } else if (action === 'restart') {
      await run(['restart'], COMPOSE_TIMEOUT_MS);
      ctx.progress(0.95);
    } else if (action === 'pull') {
      await run(['pull'], COMPOSE_PULL_TIMEOUT_MS);
      ctx.progress(0.95);
    } else if (action === 'update') {
      ctx.progress(0.1);
      await run(['pull'], COMPOSE_PULL_TIMEOUT_MS);
      ctx.progress(0.6);
      await run(['up', '-d'], COMPOSE_TIMEOUT_MS);
      ctx.progress(0.95);
    }
  }

  function actionLabel(action: StackAction | 'deploy'): string {
    switch (action) {
      case 'deploy':
      case 'up':
        return 'starting';
      case 'down':
        return 'stopping';
      case 'restart':
        return 'restarting';
      case 'pull':
        return 'downloading its images';
      case 'update':
        return 'updating';
    }
  }

  function startJob(
    row: StackRow,
    action: StackAction | 'deploy',
    meta: StackMeta,
    release: () => void,
  ): Job {
    const kind = action === 'deploy' ? 'stack.deploy' : `stack.${action}`;
    return jobs.run(kind, async (ctx) => {
      try {
        await runCompose(row, action, ctx);
        db.update(stacks).set({ updatedAt: now() }).where(eq(stacks.id, row.id)).run();
        try {
          await options.onChanged?.();
        } catch (error) {
          ctx.line(
            `The stack action finished, but refreshing the app list failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
        audit(`stack.${action}`, row.name, meta, { stackId: row.id });
        return { stackId: row.id };
      } finally {
        release();
      }
    });
  }

  async function validateFiles(
    stackName: string,
    dir: string,
    composeFile: string,
    envFile: string | null,
  ): Promise<void> {
    const result = await compose.validate({
      stackName,
      stackDir: dir,
      composeFile,
      envFile,
    });
    if (result.ok) return;
    if (result.exitCode === null && /ENOENT|spawn/i.test(result.error ?? '')) {
      throw new StackUnavailable('Docker is not answering on this machine.', result.error);
    }
    throw new StackInvalid(
      'The compose file is not valid. Check the indentation, images and ports, then try again.',
      result.output || result.error,
    );
  }

  return {
    async list() {
      reconcileFromDisk();
      return rows()
        .map(toSummary)
        .sort((a, b) => a.name.localeCompare(b.name));
    },

    find(id) {
      return toSummary(requireRow(id));
    },

    async detail(id) {
      return toDetail(requireRow(id));
    },

    async create(input, meta) {
      const nameParse = stackNameSchema.safeParse(input.name);
      if (!nameParse.success) {
        throw new StackInvalid(
          'Use a stack name with lowercase letters, numbers, dashes or underscores.',
          nameParse.error.issues[0]?.message,
        );
      }
      const name = nameParse.data;
      const release = acquire(name);
      let keepLock = false;
      let tempDir: string | null = null;
      try {
        const existing = rows().find((row) => row.name === name);
        if (existing) throw new StackExists(`A stack called ${name} already exists.`);
        const rootDir = root();
        const finalDir = join(rootDir, name);
        if (existsSync(finalDir)) {
          throw new StackExists(`A folder for ${name} already exists.`);
        }

        const ports = parsePublishedPorts(input.compose);
        await checkPorts(ports, name);
        if (input.start !== false) assertDeployAllowed();

        const env = input.env;
        tempDir = join(rootDir, `.hearth-tmp-${randomBytes(6).toString('hex')}`);
        mkdirSync(tempDir, { mode: 0o755 });
        const tempCompose = join(tempDir, 'compose.yaml');
        writeFileSync(tempCompose, input.compose, { mode: 0o644 });
        let tempEnv: string | null = null;
        if (env !== undefined && env.length > 0) {
          tempEnv = join(tempDir, '.env');
          writeFileSync(tempEnv, env, { mode: 0o600 });
        }
        await validateFiles(name, tempDir, tempCompose, tempEnv);
        if (existsSync(finalDir)) {
          throw new StackExists(`A folder for ${name} already exists.`);
        }
        if (input.start !== false) recordDeploy();
        renameSync(tempDir, finalDir);
        tempDir = null;
        const timestamp = now();
        const row: StackRow = {
          id: newId(),
          hostId,
          name,
          path: finalDir,
          composeFile: 'compose.yaml',
          envFile: env !== undefined && env.length > 0 ? '.env' : null,
          source: 'hearth',
          managed: 1,
          createdAt: timestamp,
          updatedAt: timestamp,
        };
        db.insert(stacks).values(row).run();
        audit('stack.create', name, meta, { stackId: row.id });

        let jobId: string | null = null;
        if (input.start !== false) {
          keepLock = true;
          const job = startJob(row, 'deploy', meta, release);
          jobId = job.id;
        }
        return { stack: toDetail(row), jobId };
      } finally {
        if (tempDir) {
          try {
            unlinkSync(join(tempDir, 'compose.yaml'));
          } catch {
            // already gone
          }
          try {
            unlinkSync(join(tempDir, '.env'));
          } catch {
            // already gone
          }
          try {
            rmdirSync(tempDir);
          } catch {
            // already gone
          }
        }
        if (!keepLock) release();
      }
    },

    async update(id, input, meta) {
      const row = requireRow(id);
      if (row.managed !== 1) throw new StackReadonly();
      const release = acquire(row.name);
      let composeTmp: string | null = null;
      let envTmp: string | null = null;
      try {
        let rootDir: string;
        try {
          rootDir = realpathSync(row.path);
          if (!statSync(rootDir).isDirectory()) throw new Error('not a directory');
        } catch {
          throw new StackInvalid('The stack folder could not be found.');
        }
        const composeName = actualComposeName(row);
        const existingEnv = readStackText(row, '.env');
        const nextCompose = input.compose;
        const nextEnv = input.env;
        if (nextCompose === undefined && nextEnv === undefined) {
          return toDetail(row);
        }
        if (nextCompose !== undefined) {
          const ports = parsePublishedPorts(nextCompose);
          await checkPorts(ports, row.name);
        }

        const suffix = randomBytes(4).toString('hex');
        const composeRel = `.${composeName}.hearth-tmp-${suffix}`;
        const envRel = `.env.hearth-tmp-${suffix}`;
        let validateCompose = join(rootDir, composeName);
        let validateEnv = safeExists(join(rootDir, '.env')) ? join(rootDir, '.env') : null;

        if (nextCompose !== undefined) {
          validateRelPath(composeRel);
          composeTmp = resolveForWrite(rootDir, composeRel);
          writeFileSync(composeTmp, nextCompose, { mode: 0o644 });
          validateCompose = composeTmp;
        }
        if (nextEnv !== undefined) {
          const merged = mergeMaskedEnv(existingEnv, nextEnv);
          validateRelPath(envRel);
          const envPath = resolveForWrite(rootDir, envRel);
          writeFileSync(envPath, merged, { mode: 0o600 });
          envTmp = envPath;
          validateEnv = merged.length > 0 ? envPath : null;
        }

        await validateFiles(row.name, rootDir, validateCompose, validateEnv);

        if (composeTmp) {
          const target = resolveForWrite(rootDir, composeName);
          renameSync(composeTmp, target);
          composeTmp = null;
        }
        if (nextEnv !== undefined) {
          const targetRel = '.env';
          const targetPath = resolveForWrite(rootDir, targetRel);
          if (nextEnv.length === 0) {
            try {
              unlinkSync(targetPath);
            } catch {
              // no env file to remove
            }
            if (envTmp) {
              try {
                unlinkSync(envTmp);
              } catch {
                // already gone
              }
              envTmp = null;
            }
          } else if (envTmp) {
            renameSync(envTmp, targetPath);
            envTmp = null;
          }
        }
        db.update(stacks)
          .set({
            envFile: safeExists(join(rootDir, '.env')) ? '.env' : null,
            updatedAt: now(),
          })
          .where(eq(stacks.id, row.id))
          .run();
        audit('stack.update', row.name, meta, { stackId: row.id });
        return toDetail(requireRow(row.id));
      } finally {
        for (const tmp of [composeTmp, envTmp]) {
          if (!tmp) continue;
          try {
            unlinkSync(tmp);
          } catch {
            // already gone
          }
        }
        release();
      }
    },

    async adopt(id, meta) {
      const row = requireRow(id);
      const release = acquire(row.name);
      try {
        if (row.managed !== 1) {
          if (!row.path || !isDirectory(row.path)) {
            throw new StackInvalid('The stack folder could not be found.');
          }
          db.update(stacks)
            .set({ managed: 1, updatedAt: now() })
            .where(eq(stacks.id, row.id))
            .run();
          audit('stack.adopt', row.name, meta, { stackId: row.id, path: row.path });
        }
        return toDetail(requireRow(row.id));
      } finally {
        release();
      }
    },

    async action(id, action, meta, confirm) {
      const row = requireRow(id);
      if (action === 'down' && confirm !== true) {
        throw new StackInvalid('Stopping a stack must be confirmed.');
      }
      const release = acquire(row.name);
      let keepLock = false;
      try {
        if (action === 'up' || action === 'update') {
          const text = readStackText(row, actualComposeName(row));
          if (text === null) {
            throw new StackInvalid('The compose file could not be found in this stack folder.');
          }
          const ports = parsePublishedPorts(text);
          if (action === 'up') await checkPorts(ports, row.name);
          assertDeployAllowed();
        }
        if (action === 'up' || action === 'update') recordDeploy();
        const job = startJob(row, action, meta, release);
        keepLock = true;
        return job;
      } finally {
        if (!keepLock) release();
      }
    },

    async actionNow(id, action, meta) {
      const row = requireRow(id);
      const release = acquire(row.name);
      try {
        await runCompose(row, action, { line: () => undefined, progress: () => undefined });
        db.update(stacks).set({ updatedAt: now() }).where(eq(stacks.id, row.id)).run();
        try {
          await options.onChanged?.();
        } catch {
          // The next scan catches up.
        }
        audit(`stack.${action}`, row.name, meta, { stackId: row.id });
      } finally {
        release();
      }
    },

    async updateService(id, service, meta) {
      const row = requireRow(id);
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$/.test(service)) {
        throw new StackInvalid('That service name is not usable.');
      }
      const release = acquire(row.name);
      let keepLock = false;
      try {
        const job = jobs.run('stack.update-service', async (ctx) => {
          try {
            const composeName = actualComposeName(row);
            const spec = composeSpec(row, {
              composeFile: join(row.path, composeName),
            });
            ctx.line(`Downloading the newest image for ${service}`);
            const pull = await compose.run(spec, ['pull', service], COMPOSE_PULL_TIMEOUT_MS);
            if (!pull.ok) {
              throw new StackInvalid(
                'The newest image could not be downloaded.',
                pull.output || pull.error,
              );
            }
            ctx.progress(0.6);
            const up = await compose.run(spec, ['up', '-d', service], COMPOSE_TIMEOUT_MS);
            if (!up.ok) {
              throw new StackInvalid(
                'The app could not be recreated with the newest image.',
                up.output || up.error,
              );
            }
            ctx.progress(1);
            db.update(stacks).set({ updatedAt: now() }).where(eq(stacks.id, row.id)).run();
            try {
              await options.onChanged?.();
            } catch {
              // The next scan catches up.
            }
            audit('stack.update', row.name, meta, { stackId: row.id, service });
            return { stackId: row.id, service };
          } finally {
            release();
          }
        });
        keepLock = true;
        return job;
      } finally {
        if (!keepLock) release();
      }
    },

    async remove(id, input, meta) {
      const row = requireRow(id);
      const release = acquire(row.name);
      try {
        const composeName = actualComposeName(row);
        const composeExists = safeExists(join(row.path, composeName));
        if (composeExists) {
          const spec = composeSpec(row, { composeFile: join(row.path, composeName) });
          const result = await compose.run(spec, ['down', '--remove-orphans'], COMPOSE_TIMEOUT_MS);
          if (!result.ok) {
            if (result.exitCode === null && /ENOENT|spawn/i.test(result.error ?? '')) {
              throw new StackUnavailable('Docker is not answering on this machine.', result.error);
            }
            throw new StackInvalid(
              'The stack could not be stopped, so it was not deleted.',
              result.output || result.error,
            );
          }
        }
        db.delete(stacks).where(eq(stacks.id, row.id)).run();
        try {
          await options.onChanged?.();
        } catch {
          // The next rescan removes stale app rows.
        }
        if (input.deleteFiles) {
          for (const file of [composeName, '.env']) {
            const text = readStackText(row, file);
            if (text === null) continue;
            try {
              const rootDir = realpathSync(row.path);
              unlinkSync(resolveInScope(rootDir, file));
            } catch {
              // A missing file is already deleted.
            }
          }
          try {
            rmdirSync(row.path);
          } catch {
            // Data files or other user files are kept on purpose.
          }
        }
        audit('stack.remove', row.name, meta, { stackId: row.id, deleteFiles: input.deleteFiles });
      } finally {
        release();
      }
    },

    async logs(id, tail) {
      const row = requireRow(id);
      const limit = Math.min(MAX_TAIL, Math.max(1, Math.trunc(tail)));
      const children = stackApps(row.id);
      const merged: StackLogLine[] = [];
      for (const child of children) {
        const service = serviceName(child);
        try {
          const logs = await agent.appLogs(child.id, { tail: limit });
          for (const line of logs) {
            merged.push({ service, stream: line.stream, text: line.text });
          }
        } catch {
          // A container that vanished mid-read simply contributes nothing.
        }
      }
      return { lines: merged.slice(-limit) };
    },
  };
}

function parseJson<T>(value: string | null, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}
