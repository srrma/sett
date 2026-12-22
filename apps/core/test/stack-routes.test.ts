import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';

import type { ComposeResult, ComposeRunner, ComposeSpec } from '@hearth/agent/docker';
import { loadTemplates } from '@hearth/game-templates';
import { auditLog, stacks as stacksTable, users } from '../src/db/schema.js';
import { buildServer } from '../src/http/server.js';
import { newId } from '../src/ids.js';
import { hashPassword } from '../src/security/passwords.js';
import { createEventBus } from '../src/services/event-bus.js';
import { createGameService } from '../src/services/game-service.js';
import { LOCAL_HOST_ID } from '../src/services/host-service.js';
import { createStackService } from '../src/services/stack-service.js';
import type { AgentClient } from '../src/transport/types.js';
import { fakeAgent, makeContext, type TestContext } from './helpers.js';

const PASSWORD = 'another-long-password';
const CSRF = { 'x-hearth-csrf': '1' };
const OK: ComposeResult = { ok: true, exitCode: 0, output: '', timedOut: false };

function composeOne(port = 18081): string {
  return `# keep me\nservices:\n  web:\n    image: nginx:1.27-alpine\n    ports:\n      - "${port}:80"\n`;
}

type Role = 'viewer' | 'operator' | 'admin';

type RouteHarness = {
  app: FastifyInstance;
  test: TestContext;
  stacksDir: string;
  base: string;
  calls: Call[];
  setValidate(result: ComposeResult): void;
  setRun(
    impl:
      ((verb: string[], spec: ComposeSpec) => ComposeResult | Promise<ComposeResult>) | undefined,
  ): void;
  cookies(role: Role): Promise<string>;
  settle(jobId: string): Promise<void>;
};

type Call = { verb: string[]; spec: ComposeSpec };

async function withRoutes(
  options: { agent?: AgentClient; validate?: ComposeResult } = {},
  run: (h: RouteHarness) => Promise<void>,
): Promise<void> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hearth-stack-routes-')));
  const stacksDir = join(base, 'stacks');
  mkdirSync(stacksDir);
  const agent = options.agent ?? fakeAgent;
  const test = makeContext({ agent });
  const calls: Call[] = [];
  let validateResult = options.validate ?? OK;
  let runImpl:
    ((verb: string[], spec: ComposeSpec) => ComposeResult | Promise<ComposeResult>) | undefined;
  const compose: ComposeRunner = {
    async run(spec, verb) {
      calls.push({ verb, spec });
      if (runImpl) return runImpl(verb, spec);
      spec.onOutput?.(`ran ${verb.join(' ')}`);
      return OK;
    },
    async validate(spec) {
      calls.push({ verb: ['config', '-q'], spec });
      return validateResult;
    },
  };
  test.ctx.stacks = createStackService({
    db: test.db,
    agent,
    hostId: LOCAL_HOST_ID,
    stacksDir,
    compose,
    jobs: test.ctx.jobs,
  });
  test.ctx.registry.registerLocal({
    hostId: LOCAL_HOST_ID,
    client: agent,
    apps: test.ctx.apps,
    stacks: test.ctx.stacks,
    games: createGameService({
      db: test.ctx.db,
      secretKey: Buffer.alloc(32, 7),
      templates: loadTemplates(),
      stacks: test.ctx.stacks,
      stacksDir,
      agent,
      hostId: LOCAL_HOST_ID,
      events: createEventBus(),
    }),
  });
  const hash = await hashPassword(PASSWORD);
  for (const role of ['viewer', 'operator', 'admin'] as const) {
    test.db
      .insert(users)
      .values({
        id: newId(),
        email: `${role}@home.lan`,
        name: role,
        passwordHash: hash,
        role,
        createdAt: Date.now(),
      })
      .run();
  }
  const app = await buildServer(test.ctx, { logger: false });
  try {
    const login = async (role: Role): Promise<string> => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: `${role}@home.lan`, password: PASSWORD },
        remoteAddress: '192.0.2.40',
      });
      const raw = response.headers['set-cookie'];
      const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
      return list.map((cookie) => cookie.split(';')[0]).join('; ');
    };
    await run({
      app,
      test,
      stacksDir,
      base,
      calls,
      setValidate(result) {
        validateResult = result;
      },
      setRun(impl) {
        runImpl = impl;
      },
      cookies: login,
      async settle(jobId) {
        for (let i = 0; i < 200; i += 1) {
          const job = test.ctx.jobs.find(jobId);
          if (job && job.state !== 'running') return;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        throw new Error('job did not settle');
      },
    });
  } finally {
    await app.close();
    test.sqlite.close();
    rmSync(base, { recursive: true, force: true });
  }
}

describe('stack routes', () => {
  it('lets an operator create a stack and a viewer read it, with masking and audit', async () => {
    await withRoutes({}, async ({ app, test, stacksDir, cookies, settle }) => {
      const operator = await cookies('operator');
      const viewer = await cookies('viewer');
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/hosts/local/stacks',
        headers: { cookie: operator, ...CSRF },
        payload: {
          name: 'm3demo',
          compose: composeOne(),
          env: 'TAG=secret\n',
          start: true,
        },
      });
      expect(created.statusCode).toBe(201);
      const body = created.json();
      expect(body.stack.name).toBe('m3demo');
      expect(body.stack.path).toBe(join(stacksDir, 'm3demo'));
      expect(body.stack.env).toBe('TAG=••••\n');
      expect(typeof body.jobId).toBe('string');
      await settle(body.jobId);

      expect(readFileSync(join(stacksDir, 'm3demo', 'compose.yaml'), 'utf8')).toContain(
        'nginx:1.27-alpine',
      );

      const list = await app.inject({
        url: '/api/v1/hosts/local/stacks',
        headers: { cookie: viewer },
      });
      expect(list.statusCode).toBe(200);
      expect(list.json().map((s: { name: string }) => s.name)).toEqual(['m3demo']);

      const detail = await app.inject({
        url: `/api/v1/stacks/${body.stack.id}`,
        headers: { cookie: viewer },
      });
      expect(detail.statusCode).toBe(200);
      expect(detail.json().compose).toContain('# keep me');
      expect(detail.json().env).toContain('TAG=••••');

      const logs = await app.inject({
        url: `/api/v1/stacks/${body.stack.id}/logs?tail=5`,
        headers: { cookie: viewer },
      });
      expect(logs.statusCode).toBe(200);
      expect(logs.json()).toEqual({ lines: [] });

      const job = await app.inject({
        url: `/api/v1/jobs/${body.jobId}`,
        headers: { cookie: viewer },
      });
      expect(job.statusCode).toBe(200);
      expect(job.json().state).toBe('done');

      const missingJob = await app.inject({
        url: '/api/v1/jobs/nope',
        headers: { cookie: viewer },
      });
      expect(missingJob.statusCode).toBe(404);
      expect(missingJob.json().error.code).toBe('JOB_NOT_FOUND');

      const actions = test.db
        .select()
        .from(auditLog)
        .all()
        .map((row) => row.action);
      expect(actions).toContain('stack.create');
      expect(actions).toContain('stack.deploy');
    });
  });

  it('enforces roles and CSRF on stack mutations', async () => {
    await withRoutes({}, async ({ app, cookies }) => {
      const viewer = await cookies('viewer');
      const operator = await cookies('operator');
      const admin = await cookies('admin');
      const payload = { name: 'rolecheck', compose: 'services: {}', start: false };

      const noCsrf = await app.inject({
        method: 'POST',
        url: '/api/v1/hosts/local/stacks',
        headers: { cookie: operator },
        payload,
      });
      expect(noCsrf.statusCode).toBe(403);

      const asViewer = await app.inject({
        method: 'POST',
        url: '/api/v1/hosts/local/stacks',
        headers: { cookie: viewer, ...CSRF },
        payload,
      });
      expect(asViewer.statusCode).toBe(403);

      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/hosts/local/stacks',
        headers: { cookie: operator, ...CSRF },
        payload,
      });
      expect(created.statusCode).toBe(201);
      const id = created.json().stack.id;

      const viewerEdit = await app.inject({
        method: 'PUT',
        url: `/api/v1/stacks/${id}`,
        headers: { cookie: viewer, ...CSRF },
        payload: { compose: 'services: {}' },
      });
      expect(viewerEdit.statusCode).toBe(403);

      const operatorAdopt = await app.inject({
        method: 'POST',
        url: `/api/v1/stacks/${id}/adopt`,
        headers: { cookie: operator, ...CSRF },
      });
      expect(operatorAdopt.statusCode).toBe(403);

      const operatorDelete = await app.inject({
        method: 'DELETE',
        url: `/api/v1/stacks/${id}`,
        headers: { cookie: operator, ...CSRF },
        payload: { confirm: true, deleteFiles: false },
      });
      expect(operatorDelete.statusCode).toBe(403);

      const adminDelete = await app.inject({
        method: 'DELETE',
        url: `/api/v1/stacks/${id}`,
        headers: { cookie: admin, ...CSRF },
        payload: { confirm: true, deleteFiles: false },
      });
      expect(adminDelete.statusCode).toBe(204);
    });
  });

  it('refuses invalid compose with a plain 422 and leaves no folder', async () => {
    await withRoutes(
      {
        validate: {
          ok: false,
          exitCode: 1,
          output: 'services.x.image is invalid',
          timedOut: false,
          error: 'The compose command exited with code 1.',
        },
      },
      async ({ app, stacksDir, cookies }) => {
        const operator = await cookies('operator');
        const response = await app.inject({
          method: 'POST',
          url: '/api/v1/hosts/local/stacks',
          headers: { cookie: operator, ...CSRF },
          payload: { name: 'bad', compose: 'services:\n  x:\n    image: ""\n' },
        });
        expect(response.statusCode).toBe(422);
        const error = response.json().error;
        expect(error.code).toBe('STACK_INVALID');
        expect(error.message).toContain('compose file is not valid');
        expect(error.detail).toContain('services.x.image is invalid');
        expect(existsSync(join(stacksDir, 'bad'))).toBe(false);
      },
    );
  });

  it('returns 422 PORT_IN_USE with the occupying app name', async () => {
    const agent: AgentClient = {
      ...fakeAgent,
      async listApps() {
        return [
          {
            id: 'b'.repeat(64),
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
    };
    await withRoutes({ agent }, async ({ app, stacksDir, cookies, calls }) => {
      const operator = await cookies('operator');
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/hosts/local/stacks',
        headers: { cookie: operator, ...CSRF },
        payload: { name: 'p2', compose: composeOne(18081) },
      });
      expect(response.statusCode).toBe(422);
      const error = response.json().error;
      expect(error.code).toBe('PORT_IN_USE');
      expect(error.port).toBe(18081);
      expect(error.protocol).toBe('tcp');
      expect(error.usedBy).toBe('m3demo (app)');
      expect(error.message).toContain('m3demo');
      expect(existsSync(join(stacksDir, 'p2'))).toBe(false);
      expect(calls).toEqual([]);
    });
  });

  it('requires confirmation for down and runs actions as jobs', async () => {
    await withRoutes({}, async ({ app, cookies, calls, settle, test }) => {
      const operator = await cookies('operator');
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/hosts/local/stacks',
        headers: { cookie: operator, ...CSRF },
        payload: { name: 'acts', compose: composeOne(), start: false },
      });
      const id = created.json().stack.id;

      const unconfirmed = await app.inject({
        method: 'POST',
        url: `/api/v1/stacks/${id}/down`,
        headers: { cookie: operator, ...CSRF },
        payload: {},
      });
      expect(unconfirmed.statusCode).toBe(400);

      const down = await app.inject({
        method: 'POST',
        url: `/api/v1/stacks/${id}/down`,
        headers: { cookie: operator, ...CSRF },
        payload: { confirm: true },
      });
      expect(down.statusCode).toBe(202);
      await settle(down.json().jobId);
      expect(calls.some((call) => call.verb.join(' ') === 'down --remove-orphans')).toBe(true);

      const up = await app.inject({
        method: 'POST',
        url: `/api/v1/stacks/${id}/up`,
        headers: { cookie: operator, ...CSRF },
      });
      expect(up.statusCode).toBe(202);
      await settle(up.json().jobId);

      const actions = test.db
        .select()
        .from(auditLog)
        .all()
        .map((row) => row.action);
      expect(actions).toContain('stack.down');
      expect(actions).toContain('stack.up');
    });
  });

  it('returns 409 STACK_BUSY when the stack already has a job', async () => {
    await withRoutes({}, async ({ app, cookies, setRun }) => {
      setRun(
        () =>
          new Promise<ComposeResult>(() => {
            // never resolves during the test
          }),
      );
      const operator = await cookies('operator');
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/hosts/local/stacks',
        headers: { cookie: operator, ...CSRF },
        payload: { name: 'busy', compose: 'services: {}', start: false },
      });
      const id = created.json().stack.id;
      const first = await app.inject({
        method: 'POST',
        url: `/api/v1/stacks/${id}/pull`,
        headers: { cookie: operator, ...CSRF },
      });
      expect(first.statusCode).toBe(202);
      const second = await app.inject({
        method: 'POST',
        url: `/api/v1/stacks/${id}/restart`,
        headers: { cookie: operator, ...CSRF },
      });
      expect(second.statusCode).toBe(409);
      expect(second.json().error.code).toBe('STACK_BUSY');
    });
  });

  it('keeps an imported stack read-only until an admin adopts it', async () => {
    await withRoutes({}, async ({ app, test, base, cookies }) => {
      const external = join(base, 'legacy');
      mkdirSync(external);
      writeFileSync(join(external, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
      test.db
        .insert(stacksTable)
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
      const operator = await cookies('operator');
      const admin = await cookies('admin');
      const list = await app.inject({
        url: '/api/v1/hosts/local/stacks',
        headers: { cookie: operator },
      });
      expect(list.json()[0]).toMatchObject({ name: 'legacy', managed: false, editable: false });

      const readOnly = await app.inject({
        method: 'PUT',
        url: '/api/v1/stacks/imp1',
        headers: { cookie: operator, ...CSRF },
        payload: { compose: 'services: {}' },
      });
      expect(readOnly.statusCode).toBe(422);
      expect(readOnly.json().error.code).toBe('STACK_READONLY');

      const adopted = await app.inject({
        method: 'POST',
        url: '/api/v1/stacks/imp1/adopt',
        headers: { cookie: admin, ...CSRF },
      });
      expect(adopted.statusCode).toBe(200);
      expect(adopted.json()).toMatchObject({ managed: true, editable: true, path: external });

      const edited = await app.inject({
        method: 'PUT',
        url: '/api/v1/stacks/imp1',
        headers: { cookie: operator, ...CSRF },
        payload: { compose: '# keep me\nservices:\n  web:\n    image: nginx:1.28\n' },
      });
      expect(edited.statusCode).toBe(200);
      expect(edited.json().compose).toContain('# keep me');
      expect(readFileSync(join(external, 'compose.yaml'), 'utf8')).toContain('nginx:1.28');
    });
  });

  it('answers 404 STACK_NOT_FOUND and a plain error for unknown stacks', async () => {
    await withRoutes({}, async ({ app, cookies }) => {
      const viewer = await cookies('viewer');
      const response = await app.inject({
        url: '/api/v1/stacks/missing',
        headers: { cookie: viewer },
      });
      expect(response.statusCode).toBe(404);
      expect(response.json().error.code).toBe('STACK_NOT_FOUND');
      expect(response.json().error.message).toContain('does not know that stack');
    });
  });
});
