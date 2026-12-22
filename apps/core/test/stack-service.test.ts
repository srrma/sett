import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { ComposeResult, ComposeRunner, ComposeSpec } from '@hearth/agent/docker';
import { openDatabase } from '../src/db/index.js';
import { apps, auditLog, stacks as stacksTable } from '../src/db/schema.js';
import { createEventBus } from '../src/services/event-bus.js';
import { ensureLocalHost, LOCAL_HOST_ID } from '../src/services/host-service.js';
import { createJobService, type JobService } from '../src/services/job-service.js';
import {
  createStackService,
  maskEnv,
  mergeMaskedEnv,
  parsePublishedPorts,
  PortInUseError,
  StackBusy,
  StackExists,
  StackInvalid,
  StackNotFound,
  StackRateLimited,
  StackReadonly,
  StackUnavailable,
  type StackService,
} from '../src/services/stack-service.js';
import type { AgentClient } from '../src/transport/types.js';
import { fakeAgent } from './helpers.js';

const OK: ComposeResult = { ok: true, exitCode: 0, output: '', timedOut: false };

type Call = { verb: string[]; spec: ComposeSpec };

function makeRunner(
  initial: {
    validate?: ComposeResult;
    run?: (verb: string[], spec: ComposeSpec) => Promise<ComposeResult> | ComposeResult;
  } = {},
) {
  const calls: Call[] = [];
  let validateResult = initial.validate ?? OK;
  let runImpl = initial.run;
  const runner: ComposeRunner = {
    async run(spec, verb) {
      calls.push({ verb, spec });
      if (runImpl) return await runImpl(verb, spec);
      spec.onOutput?.(`ran ${verb.join(' ')}`);
      return OK;
    },
    async validate(spec) {
      calls.push({ verb: ['config', '-q'], spec });
      return validateResult;
    },
  };
  return {
    runner,
    calls,
    setValidate(result: ComposeResult) {
      validateResult = result;
    },
    setRun(impl: typeof runImpl) {
      runImpl = impl;
    },
  };
}

const containers = (overrides: Partial<AgentClient> = {}): AgentClient => ({
  ...fakeAgent,
  ...overrides,
});

function withHarness(
  options: {
    agent?: AgentClient;
    runner?: ReturnType<typeof makeRunner>;
    deployLimit?: number;
    deployWindowMs?: number;
    now?: () => number;
    onChanged?: () => Promise<void> | void;
  } = {},
  run: (h: {
    base: string;
    stacksDir: string;
    stacks: StackService;
    jobs: JobService;
    db: ReturnType<typeof openDatabase>['db'];
    runner: ReturnType<typeof makeRunner>;
    cleanup(): void;
  }) => Promise<void>,
): Promise<void> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hearth-stack-')));
  const stacksDir = join(base, 'stacks');
  mkdirSync(stacksDir);
  const { sqlite, db } = openDatabase(':memory:');
  ensureLocalHost(db, null);
  const events = createEventBus();
  const jobs = createJobService({ events });
  const made = options.runner ?? makeRunner();
  const agent = options.agent ?? containers();
  const stacksService = createStackService({
    db,
    agent,
    hostId: LOCAL_HOST_ID,
    stacksDir,
    compose: made.runner,
    jobs,
    deployLimit: options.deployLimit,
    deployWindowMs: options.deployWindowMs,
    now: options.now,
    onChanged: options.onChanged,
  });
  const cleanup = () => {
    sqlite.close();
    rmSync(base, { recursive: true, force: true });
  };
  return run({
    base,
    stacksDir,
    stacks: stacksService,
    jobs,
    db,
    runner: made,
    cleanup,
  }).finally(cleanup);
}

const meta = { userId: 'u1', ip: '127.0.0.1' };

async function settle(jobs: JobService, id: string) {
  for (let i = 0; i < 200; i += 1) {
    const job = jobs.find(id);
    if (job && job.state !== 'running') return job;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('job did not settle');
}

const composeOne = `services:
  web:
    image: nginx:1.27-alpine
    ports:
      - "18081:80"
`;

afterEach(() => {
  // Every harness cleans up in withHarness's finally.
});

describe('compose parsing and env masking', () => {
  it('reads host ports from short and long syntax, including ranges and udp', () => {
    const ports = parsePublishedPorts(
      `services:
  web:
    image: nginx
    ports:
      - "18081:80"
      - "127.0.0.1:18082:80"
      - "18083-18084:80"
      - "5353:53/udp"
      - "[::1]:18085:80"
  dns:
    image: coredns
    ports:
      - target: 53
        published: 5354
        protocol: udp
      - target: 80
        published: "18081"
`,
    );
    expect(ports).toEqual([
      { port: 5353, proto: 'udp' },
      { port: 5354, proto: 'udp' },
      { port: 18081, proto: 'tcp' },
      { port: 18082, proto: 'tcp' },
      { port: 18083, proto: 'tcp' },
      { port: 18084, proto: 'tcp' },
      { port: 18085, proto: 'tcp' },
    ]);
  });

  it('ignores missing ports and refuses broken YAML and custom tags', () => {
    expect(parsePublishedPorts('services:\n  web:\n    image: nginx\n')).toEqual([]);
    expect(() => parsePublishedPorts('services:\n  web:\n    image: [')).toThrow(StackInvalid);
    expect(() =>
      parsePublishedPorts('services:\n  web:\n    image: !include /etc/passwd\n'),
    ).toThrow(StackInvalid);
  });

  it('masks env values, keeps comments, and preserves stored values on round-trip', () => {
    const old = '# keep me\nSECRET=one\nQUOTED="two words"\nEMPTY=\n';
    const masked = maskEnv(old);
    expect(masked).toContain('# keep me');
    expect(masked).toContain('SECRET=••••');
    expect(masked).toContain('EMPTY=••••');
    expect(masked).not.toContain('one');

    const merged = mergeMaskedEnv(old, `${masked}NEW=three\n`);
    expect(merged).toContain('SECRET=one');
    expect(merged).toContain('QUOTED="two words"');
    expect(merged).toContain('EMPTY=');
    expect(merged).toContain('NEW=three');
    expect(merged).not.toContain('••••');
  });
});

describe('creating, editing and adopting stacks', () => {
  it('validates a temp copy, then keeps compose 0644 and env 0600 and runs a deploy job', async () => {
    await withHarness({}, async ({ stacksDir, stacks, jobs, db, runner }) => {
      const result = await stacks.create(
        {
          name: 'm3demo',
          compose: composeOne,
          env: 'TAG=one\n# comment\n',
          start: true,
        },
        meta,
      );
      expect(result.jobId).toBeTruthy();
      const finalDir = join(stacksDir, 'm3demo');
      expect(existsSync(finalDir)).toBe(true);
      expect(statSync(join(finalDir, 'compose.yaml')).mode & 0o777).toBe(0o644);
      expect(statSync(join(finalDir, '.env')).mode & 0o777).toBe(0o600);
      expect(runner.calls[0]?.spec.composeFile).toContain('.hearth-tmp-');
      expect(readdirSync(stacksDir)).toEqual(['m3demo']);

      const job = await settle(jobs, result.jobId ?? '');
      expect(job?.state).toBe('done');
      expect(job?.log).toContain('ran up -d');
      expect(runner.calls.some((call) => call.verb.join(' ') === 'up -d')).toBe(true);

      expect(result.stack.env).toBe('TAG=••••\n# comment\n');
      expect(result.stack.services).toEqual([]);
      const actions = db
        .select()
        .from(auditLog)
        .all()
        .map((row) => row.action);
      expect(actions).toContain('stack.create');
      expect(actions).toContain('stack.deploy');
    });
  });

  it('refuses an invalid compose file and leaves nothing behind', async () => {
    const runner = makeRunner({
      validate: {
        ok: false,
        exitCode: 1,
        output: 'services.x.image: invalid',
        timedOut: false,
        error: 'The compose command exited with code 1.',
      },
    });
    await withHarness({ runner }, async ({ stacksDir, stacks, db }) => {
      await expect(
        stacks.create({ name: 'bad', compose: 'services:\n  x:\n    image: [' }, meta),
      ).rejects.toBeInstanceOf(StackInvalid);
      expect(readdirSync(stacksDir)).toEqual([]);
      expect(db.select().from(stacksTable).all()).toEqual([]);
    });
  });

  it('rejects duplicate names, unsupported names and start:false without a job', async () => {
    await withHarness({}, async ({ stacks, jobs }) => {
      await expect(
        stacks.create({ name: 'Bad Name', compose: composeOne }, meta),
      ).rejects.toBeInstanceOf(StackInvalid);
      const first = await stacks.create(
        { name: 'quiet', compose: 'services: {}', start: false },
        meta,
      );
      expect(first.jobId).toBeNull();
      expect(jobs.find('nope')).toBeNull();
      await expect(
        stacks.create({ name: 'quiet', compose: 'services: {}', start: false }, meta),
      ).rejects.toBeInstanceOf(StackExists);
    });
  });

  it('refuses a published host port used by an app or another program', async () => {
    const agent = containers({
      async listApps() {
        return [
          {
            id: 'a'.repeat(64),
            name: 'm3demo',
            image: 'nginx',
            imageDigest: null,
            state: 'running',
            health: 'none',
            exitCode: null,
            ports: [{ privatePort: 80, publicPort: 18081, type: 'tcp' }],
            labels: { 'com.docker.compose.project': 'm3demo' },
            createdAt: 1,
            startedAt: 1,
          },
        ];
      },
    });
    await withHarness({ agent }, async ({ stacksDir, stacks }) => {
      await expect(stacks.create({ name: 'p2', compose: composeOne }, meta)).rejects.toMatchObject({
        name: 'PortInUseError',
        port: 18081,
        protocol: 'tcp',
        usedBy: 'm3demo (app)',
      });
      expect(readdirSync(stacksDir)).toEqual([]);
    });

    const hostAgent = containers({
      async listeningPorts() {
        return [{ port: 18081, proto: 'tcp' }];
      },
    });
    await withHarness({ agent: hostAgent }, async ({ stacks }) => {
      const error = await stacks.create({ name: 'p3', compose: composeOne }, meta).catch((e) => e);
      expect(error).toBeInstanceOf(PortInUseError);
      expect(error.usedBy).toBeNull();
      expect(error.message).toContain('another program');
    });
  });

  it('allows a port that the same stack already publishes', async () => {
    const agent = containers({
      async listApps() {
        return [
          {
            id: 'a'.repeat(64),
            name: 'm3demo-web-1',
            image: 'nginx',
            imageDigest: null,
            state: 'running',
            health: 'none',
            exitCode: null,
            ports: [{ privatePort: 80, publicPort: 18081, type: 'tcp' }],
            labels: { 'com.docker.compose.project': 'm3demo' },
            createdAt: 1,
            startedAt: 1,
          },
        ];
      },
    });
    await withHarness({ agent }, async ({ stacks, jobs }) => {
      const stack = await stacks.create(
        { name: 'm3demo', compose: composeOne, start: false },
        meta,
      );
      const job = await stacks.action(stack.stack.id, 'up', meta);
      expect((await settle(jobs, job.id))?.state).toBe('done');
    });
  });

  it('validates edits before rename, preserves comments, and keeps masked secrets', async () => {
    const runner = makeRunner();
    await withHarness({ runner }, async ({ stacksDir, stacks }) => {
      const created = await stacks.create(
        {
          name: 'editme',
          compose: '# keep me\nservices:\n  web:\n    image: nginx:1.27\n',
          env: '# env comment\nSECRET=one\nOTHER=two\n',
          start: false,
        },
        meta,
      );
      const id = created.stack.id;
      const dir = join(stacksDir, 'editme');
      const detail = await stacks.detail(id);
      expect(detail.env).toContain('SECRET=••••');

      const updated = await stacks.update(
        id,
        {
          compose: '# keep me\nservices:\n  web:\n    image: nginx:1.28\n',
          env: `${detail.env}NEW=three`,
        },
        meta,
      );
      expect(updated.compose).toContain('# keep me');
      expect(updated.compose).toContain('nginx:1.28');
      const envOnDisk = readFileSync(join(dir, '.env'), 'utf8');
      expect(envOnDisk).toContain('SECRET=one');
      expect(envOnDisk).toContain('OTHER=two');
      expect(envOnDisk).toContain('NEW=three');
      expect(updated.env).not.toContain('one');

      const changed = await stacks.update(id, { env: 'SECRET=changed\nOTHER=two\n' }, meta);
      expect(readFileSync(join(dir, '.env'), 'utf8')).toContain('SECRET=changed');
      expect(changed.env).toContain('SECRET=••••');

      runner.setValidate({
        ok: false,
        exitCode: 1,
        output: 'bad compose',
        timedOut: false,
        error: 'invalid',
      });
      await expect(stacks.update(id, { compose: 'services: {' }, meta)).rejects.toBeInstanceOf(
        StackInvalid,
      );
      expect(readFileSync(join(dir, 'compose.yaml'), 'utf8')).toContain('nginx:1.28');
      expect(readdirSync(dir).filter((name) => name.includes('hearth-tmp'))).toEqual([]);

      runner.setValidate(OK);
      const cleared = await stacks.update(id, { env: '' }, meta);
      expect(cleared.env).toBeNull();
      expect(existsSync(join(dir, '.env'))).toBe(false);
    });
  });

  it('refuses an edit that would bind a port already in use', async () => {
    const agent = containers({
      async listeningPorts() {
        return [{ port: 18099, proto: 'tcp' }];
      },
    });
    await withHarness({ agent }, async ({ stacks, stacksDir }) => {
      const created = await stacks.create(
        { name: 'ed', compose: 'services:\n  web:\n    image: nginx\n', start: false },
        meta,
      );
      await expect(
        stacks.update(
          created.stack.id,
          {
            compose: 'services:\n  web:\n    image: nginx\n    ports:\n      - "18099:80"\n',
          },
          meta,
        ),
      ).rejects.toBeInstanceOf(PortInUseError);
      expect(readFileSync(join(stacksDir, 'ed', 'compose.yaml'), 'utf8')).not.toContain('18099');
    });
  });

  it('keeps an imported stack read-only until an admin adopts its directory', async () => {
    await withHarness({}, async ({ base, stacks, db }) => {
      const external = join(base, 'external', 'legacy');
      mkdirSync(external, { recursive: true });
      writeFileSync(join(external, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
      db.insert(stacksTable)
        .values({
          id: 'imp1',
          hostId: LOCAL_HOST_ID,
          name: 'legacy',
          path: external,
          composeFile: 'compose.yaml',
          envFile: null,
          source: 'imported',
          managed: 0,
          createdAt: 1,
          updatedAt: 1,
        })
        .run();

      const before = await stacks.detail('imp1');
      expect(before.managed).toBe(false);
      expect(before.editable).toBe(false);
      expect(before.source).toBe('imported');
      await expect(stacks.update('imp1', { compose: 'services: {}' }, meta)).rejects.toBeInstanceOf(
        StackReadonly,
      );

      const adopted = await stacks.adopt('imp1', meta);
      expect(adopted.managed).toBe(true);
      expect(adopted.editable).toBe(true);
      expect(readdirSync(external)).toEqual(['compose.yaml']);
      const edited = await stacks.update(
        'imp1',
        { compose: 'services:\n  web:\n    image: nginx:1.28\n' },
        meta,
      );
      expect(edited.compose).toContain('nginx:1.28');
      const actions = db
        .select()
        .from(auditLog)
        .all()
        .map((row) => row.action);
      expect(actions).toContain('stack.adopt');
      expect(actions).toContain('stack.update');
    });
  });
});

describe('stack actions, jobs and deletion', () => {
  it('runs up/down/restart/pull/update with the right verbs and requires confirm for down', async () => {
    await withHarness({}, async ({ stacks, jobs, runner }) => {
      const created = await stacks.create(
        { name: 'm3demo', compose: composeOne, start: false },
        meta,
      );
      const id = created.stack.id;
      await expect(stacks.action(id, 'down', meta)).rejects.toBeInstanceOf(StackInvalid);

      const down = await stacks.action(id, 'down', meta, true);
      expect((await settle(jobs, down.id))?.state).toBe('done');
      const downCall = runner.calls.find((call) => call.verb[0] === 'down');
      expect(downCall?.verb).toEqual(['down', '--remove-orphans']);
      expect(downCall?.verb).not.toContain('-v');

      const restart = await stacks.action(id, 'restart', meta);
      await settle(jobs, restart.id);
      expect(runner.calls.some((call) => call.verb[0] === 'restart')).toBe(true);

      const pull = await stacks.action(id, 'pull', meta);
      await settle(jobs, pull.id);
      expect(runner.calls.some((call) => call.verb[0] === 'pull')).toBe(true);

      runner.calls.length = 0;
      const update = await stacks.action(id, 'update', meta);
      const job = await settle(jobs, update.id);
      expect(job?.state).toBe('done');
      expect(runner.calls.map((call) => call.verb.join(' '))).toEqual(['pull', 'up -d']);
    });
  });

  it('refuses a second action while one is running, then frees the stack', async () => {
    let release: ((result: ComposeResult) => void) | null = null;
    const runner = makeRunner({
      run: (_verb, spec) => {
        return new Promise<ComposeResult>((resolve) => {
          release = resolve;
          spec.onOutput?.('working');
        });
      },
    });
    await withHarness({ runner }, async ({ stacks, jobs }) => {
      const created = await stacks.create(
        { name: 'busy', compose: 'services: {}', start: false },
        meta,
      );
      const id = created.stack.id;
      const first = await stacks.action(id, 'pull', meta);
      await expect(stacks.action(id, 'restart', meta)).rejects.toBeInstanceOf(StackBusy);
      expect(release).toBeTruthy();
      release?.(OK);
      expect((await settle(jobs, first.id))?.state).toBe('done');
      const next = await stacks.action(id, 'restart', meta);
      expect(next.id).not.toBe(first.id);
    });
  });

  it('limits deploys per host and leaves no stack behind when create is rate limited', async () => {
    let clock = 10_000;
    await withHarness(
      { deployLimit: 1, deployWindowMs: 60_000, now: () => clock },
      async ({ stacks, jobs, stacksDir }) => {
        const first = await stacks.create({ name: 'one', compose: composeOne, start: true }, meta);
        await settle(jobs, first.jobId ?? '');
        const error = await stacks
          .create({ name: 'two', compose: composeOne, start: true }, meta)
          .catch((e) => e);
        expect(error).toBeInstanceOf(StackRateLimited);
        expect(error.retryAfterSeconds).toBeGreaterThan(0);
        expect(existsSync(join(stacksDir, 'two'))).toBe(false);
        expect((await stacks.list()).map((stack) => stack.name)).toEqual(['one']);

        clock += 60_000;
        const later = await stacks.create({ name: 'two', compose: composeOne, start: true }, meta);
        expect((await settle(jobs, later.jobId ?? ''))?.state).toBe('done');
      },
    );
  });

  it('records a failed job and releases the stack for the next try', async () => {
    const runner = makeRunner({
      run: () => ({
        ok: false,
        exitCode: 1,
        output: 'boom',
        timedOut: false,
        error: 'The compose command exited with code 1.',
      }),
    });
    await withHarness({ runner }, async ({ stacks, jobs }) => {
      const created = await stacks.create(
        { name: 'failer', compose: 'services: {}', start: false },
        meta,
      );
      const job = await stacks.action(created.stack.id, 'up', meta);
      const settled = await settle(jobs, job.id);
      expect(settled?.state).toBe('failed');
      expect(settled?.error).toContain('could not finish starting');
      expect(settled?.log).toContain('boom');

      runner.setRun(undefined);
      const retry = await stacks.action(created.stack.id, 'restart', meta);
      expect((await settle(jobs, retry.id))?.state).toBe('done');
    });
  });

  it('stops a stack, keeps data by default, and only removes files when asked', async () => {
    await withHarness({}, async ({ stacks, db, runner }) => {
      const created = await stacks.create(
        { name: 'removable', compose: composeOne, env: 'A=1\n', start: false },
        meta,
      );
      const id = created.stack.id;
      const dir = created.stack.path;
      mkdirSync(join(dir, 'data'));
      writeFileSync(join(dir, 'data', 'world.dat'), 'precious');

      await stacks.remove(id, { deleteFiles: false }, meta);
      expect(() => stacks.find(id)).toThrow(StackNotFound);
      expect(existsSync(join(dir, 'compose.yaml'))).toBe(true);
      expect(db.select().from(stacksTable).all()).toEqual([]);
      expect(runner.calls.some((call) => call.verb.join(' ') === 'down --remove-orphans')).toBe(
        true,
      );

      const second = await stacks.create(
        { name: 'removable2', compose: composeOne, env: 'A=1\n', start: false },
        meta,
      );
      mkdirSync(join(second.stack.path, 'data'));
      writeFileSync(join(second.stack.path, 'data', 'world.dat'), 'precious');
      await stacks.remove(second.stack.id, { deleteFiles: true }, meta);
      expect(existsSync(join(second.stack.path, 'compose.yaml'))).toBe(false);
      expect(existsSync(join(second.stack.path, '.env'))).toBe(false);
      expect(readFileSync(join(second.stack.path, 'data', 'world.dat'), 'utf8')).toBe('precious');

      const third = await stacks.create(
        { name: 'emptyish', compose: composeOne, start: false },
        meta,
      );
      await stacks.remove(third.stack.id, { deleteFiles: true }, meta);
      expect(existsSync(third.stack.path)).toBe(false);
    });
  });

  it('keeps the stack row when compose refuses to stop it', async () => {
    const runner = makeRunner();
    await withHarness({ runner }, async ({ stacks }) => {
      const created = await stacks.create(
        { name: 'stuck', compose: 'services: {}', start: false },
        meta,
      );
      runner.setRun(() => ({
        ok: false,
        exitCode: 1,
        output: 'daemon said no',
        timedOut: false,
        error: 'The compose command exited with code 1.',
      }));
      await expect(
        stacks.remove(created.stack.id, { deleteFiles: true }, meta),
      ).rejects.toBeInstanceOf(StackInvalid);
      expect((await stacks.list()).map((stack) => stack.name)).toEqual(['stuck']);

      runner.setRun(() => ({
        ok: false,
        exitCode: null,
        output: '',
        timedOut: false,
        error: 'spawn docker ENOENT',
      }));
      await expect(
        stacks.remove(created.stack.id, { deleteFiles: true }, meta),
      ).rejects.toBeInstanceOf(StackUnavailable);
    });
  });

  it('merges app logs with service names and respects the tail', async () => {
    const agent = containers({
      async listApps() {
        return [];
      },
      async appLogs(id) {
        if (id === 'c1') {
          return [
            { stream: 'stdout', text: 'web one' },
            { stream: 'stderr', text: 'web two' },
          ];
        }
        return [{ stream: 'stdout', text: 'db one' }];
      },
    });
    await withHarness({ agent }, async ({ stacks, db }) => {
      const created = await stacks.create(
        {
          name: 'logs',
          compose: 'services:\n  web:\n    image: nginx\n  db:\n    image: postgres\n',
          start: false,
        },
        meta,
      );
      const now = Date.now();
      db.insert(apps)
        .values([
          {
            id: 'c1',
            hostId: LOCAL_HOST_ID,
            stackId: created.stack.id,
            name: 'logs-web-1',
            image: 'nginx',
            state: 'running',
            labelsJson: JSON.stringify({ 'com.docker.compose.service': 'web' }),
            updatedAt: now,
          },
          {
            id: 'c2',
            hostId: LOCAL_HOST_ID,
            stackId: created.stack.id,
            name: 'logs-db-1',
            image: 'postgres',
            state: 'running',
            labelsJson: JSON.stringify({ 'com.docker.compose.service': 'db' }),
            updatedAt: now,
          },
        ])
        .run();
      const logs = await stacks.logs(created.stack.id, 2);
      expect(logs.lines).toHaveLength(2);
      expect(logs.lines.at(-1)?.service).toBe('db');
      const all = await stacks.logs(created.stack.id, 100);
      expect(all.lines[0]).toEqual({ service: 'web', stream: 'stdout', text: 'web one' });
      expect(all.lines[1]).toEqual({ service: 'web', stream: 'stderr', text: 'web two' });
      const summary = await stacks.list();
      expect(summary[0]?.services.map((svc) => svc.name)).toEqual(['web', 'db']);
      expect(summary[0]?.total).toBe(2);
      expect(summary[0]?.running).toBe(2);
    });
  });

  it('recovers a stack folder from disk without duplicating rows', async () => {
    await withHarness({}, async ({ stacksDir, stacks }) => {
      const manual = join(stacksDir, 'manual');
      mkdirSync(manual);
      writeFileSync(join(manual, 'compose.yml'), 'services: {}');
      mkdirSync(join(stacksDir, '.hearth-tmp-abc'));
      writeFileSync(join(stacksDir, 'not-a-folder'), 'x');
      const outside = join(stacksDir, '..', 'outside');
      mkdirSync(outside);
      symlinkSync(outside, join(stacksDir, 'linkdir'));

      const first = await stacks.list();
      expect(first.map((stack) => stack.name)).toEqual(['manual']);
      expect(first[0]?.composeFile).toBe('compose.yml');
      expect(first[0]?.managed).toBe(true);
      const second = await stacks.list();
      expect(second).toHaveLength(1);
      expect((await stacks.detail(first[0]?.id ?? '')).compose).toBe('services: {}');
    });
  });

  it('answers not found for an unknown stack', async () => {
    await withHarness({}, async ({ stacks }) => {
      await expect(stacks.detail('missing')).rejects.toBeInstanceOf(StackNotFound);
      expect(() => stacks.find('missing')).toThrow(StackNotFound);
    });
  });
});
