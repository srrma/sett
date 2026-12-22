import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { eq } from 'drizzle-orm';

import type { ComposeResult, ComposeRunner, ComposeSpec } from '@hearth/agent/docker';
import { loadTemplates } from '@hearth/game-templates';
import {
  apps as appsTable,
  auditLog,
  games as gamesTable,
  stacks as stacksTable,
  users,
} from '../src/db/schema.js';
import { buildServer } from '../src/http/server.js';
import { newId } from '../src/ids.js';
import { hashPassword } from '../src/security/passwords.js';
import { createEventBus } from '../src/services/event-bus.js';
import {
  createGameService,
  GameConsoleReadOnly,
  GameConsoleUnavailable,
  hostPortOf,
  playersFromLog,
  scheduledBackupDue,
} from '../src/services/game-service.js';
import { StackBusy } from '../src/services/stack-service.js';
import { toApiError } from '../src/http/routes/games.js';
import { LOCAL_HOST_ID } from '../src/services/host-service.js';
import { createStackService } from '../src/services/stack-service.js';
import type { AgentClient } from '../src/transport/types.js';
import { fakeAgent, makeContext, type TestContext } from './helpers.js';

const PASSWORD = 'another-long-password';
const CSRF = { 'x-hearth-csrf': '1' };
const OK: ComposeResult = { ok: true, exitCode: 0, output: '', timedOut: false };

type Role = 'viewer' | 'operator' | 'admin';

type Call = { verb: string[]; spec: ComposeSpec };

type ConsoleFrame = { t?: string; d?: string; code?: string; message?: string };

type Harness = {
  app: FastifyInstance;
  test: TestContext;
  stacksDir: string;
  calls: Call[];
  rcon: Array<{ gameId: string; command: string }>;
  stdin: Array<{ appId: string; text: string }>;
  configWrites: Array<{ path: string; format: string }>;
  events: ReturnType<typeof createEventBus>;
  origin: string;
  cookies(role: Role): Promise<string>;
  settle(jobId: string): Promise<void>;
  /** Pretend the server came up: the apps row is what the service reads. */
  markRunning(): Promise<void>;
  createGame(payload?: Record<string, unknown>): Promise<CreateGameResult>;
};

/** Listens on nothing, but records every console call the service makes. */
function recordingAgent(log: {
  rcon: Array<{ gameId: string; command: string }>;
  stdin: Array<{ appId: string; text: string }>;
  configWrites: Array<{ path: string; format: string }>;
}): AgentClient {
  return {
    ...fakeAgent,
    async gameRcon(gameId: string, command: string) {
      log.rcon.push({ gameId, command });
      return 'There are 1 of a max of 20 players online: Steve';
    },
    async sendConsoleInput(appId: string, text: string) {
      log.stdin.push({ appId, text });
    },
    async gameConfigWrite(_scope: unknown, path: string, format: string) {
      log.configWrites.push({ path, format });
      return { ok: true };
    },
  };
}

/**
 * The console socket as a page uses it: text frames in order, binary log
 * frames ignored. No Origin header, as from a script.
 */
function openConsole(
  origin: string,
  cookie: string,
  gameId: string,
): {
  next(timeoutMs?: number): Promise<ConsoleFrame>;
  send(frame: unknown): void;
  close(): void;
} {
  const socket = new WebSocket(
    `ws://${new URL(origin).host}/api/v1/ws/stream?kind=gamelog&gameId=${gameId}`,
    { headers: { cookie } },
  );
  const queued: ConsoleFrame[] = [];
  const waiters: ((frame: ConsoleFrame) => void)[] = [];
  socket.on('message', (data: Buffer) => {
    let frame: ConsoleFrame;
    try {
      frame = JSON.parse(data.toString()) as ConsoleFrame;
    } catch {
      return;
    }
    const waiter = waiters.shift();
    if (waiter) waiter(frame);
    else queued.push(frame);
  });
  socket.on('error', () => undefined);
  return {
    next(timeoutMs = 1500) {
      const frame = queued.shift();
      if (frame) return Promise.resolve(frame);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('timed out waiting for a console frame')),
          timeoutMs,
        );
        waiters.push((next) => {
          clearTimeout(timer);
          resolve(next);
        });
      });
    },
    send(frame) {
      socket.send(JSON.stringify(frame));
    },
    close() {
      socket.close();
    },
  };
}

type CreateGameBody = {
  gameId: string;
  stackId: string;
  state: string;
  jobId: string | null;
};

type GameErrorBody = { error: { code: string; message: string } };

type CreateGameResult = { status: number; body: CreateGameBody | GameErrorBody };

/** The created game, or the failure thrown so a test fails with its message. */
function okBody(result: CreateGameResult): CreateGameBody {
  if ('error' in result.body) throw new Error(result.body.error.message);
  return result.body;
}

async function withGames(
  run: (h: Harness) => Promise<void>,
  options: { agent?: AgentClient; commandLimit?: number } = {},
): Promise<void> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hearth-games-')));
  const stacksDir = join(base, 'stacks');
  mkdirSync(stacksDir);
  const rcon: Harness['rcon'] = [];
  const stdin: Harness['stdin'] = [];
  const configWrites: Harness['configWrites'] = [];
  const agent = options.agent ?? recordingAgent({ rcon, stdin, configWrites });
  const test = makeContext({ agent });
  const calls: Call[] = [];
  const events = createEventBus();
  const compose: ComposeRunner = {
    async run(spec, verb) {
      calls.push({ verb, spec });
      spec.onOutput?.(`ran ${verb.join(' ')}`);
      return OK;
    },
    async validate(spec) {
      calls.push({ verb: ['config', '-q'], spec });
      return OK;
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
      events,
      commandLimit: options.commandLimit,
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
  // A real port, so a page's console socket can be opened against it.
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const origin = `http://127.0.0.1:${port}`;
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
  try {
    await run({
      app,
      test,
      stacksDir,
      calls,
      rcon,
      stdin,
      configWrites,
      events,
      origin,
      cookies: login,
      async markRunning() {
        const stack = test.db.select().from(stacksTable).all()[0]!;
        test.db
          .insert(appsTable)
          .values({
            id: 'a'.repeat(64),
            hostId: LOCAL_HOST_ID,
            stackId: stack.id,
            name: `hearth-${stack.name}`,
            image: 'itzg/minecraft-server:java25',
            state: 'running',
            createdAt: Date.now(),
            updatedAt: Date.now(),
          })
          .run();
      },
      async settle(jobId) {
        for (let i = 0; i < 200; i += 1) {
          const job = test.ctx.jobs.find(jobId);
          if (job && job.state !== 'running') return;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        throw new Error('job did not settle');
      },
      async createGame(payload = {}) {
        const operator = await login('operator');
        const response = await app.inject({
          method: 'POST',
          url: '/api/v1/hosts/local/games',
          headers: { cookie: operator, ...CSRF },
          payload: {
            templateId: 'minecraft-paper',
            displayName: 'Family server',
            eulaAccepted: true,
            limits: { cpus: 2, memoryMb: 4096 },
            ...payload,
          },
        });
        return {
          status: response.statusCode,
          body: response.json() as CreateGameBody | GameErrorBody,
        };
      },
    });
  } finally {
    await app.close();
    test.sqlite.close();
    rmSync(base, { recursive: true, force: true });
  }
}

describe('the game port map', () => {
  it('gives the first port the chosen port and each next one +1', () => {
    const templates = loadTemplates();
    const paper = templates.find((template) => template.id === 'minecraft-paper')!;
    expect(hostPortOf(paper, 25565, 'game')).toBe(25565);
    expect(hostPortOf(paper, 25565, 'rcon')).toBe(25566);
    expect(hostPortOf(paper, 25565, 'nope')).toBeNull();
  });
});

describe('game routes', () => {
  it('lists templates and an empty game list', async () => {
    await withGames(async ({ app, cookies }) => {
      const viewer = await cookies('viewer');
      const templates = await app.inject({
        url: '/api/v1/games/templates',
        headers: { cookie: viewer },
      });
      expect(templates.statusCode).toBe(200);
      expect(templates.json().map((t: { id: string }) => t.id)).toContain('minecraft-paper');

      const list = await app.inject({
        url: '/api/v1/hosts/local/games',
        headers: { cookie: viewer },
      });
      expect(list.statusCode).toBe(200);
      expect(list.json()).toEqual([]);
    });
  });

  it('creates a game with a stack, a data folder, and a secret outside compose', async () => {
    await withGames(async ({ app, cookies, stacksDir, settle, test }) => {
      const operator = await cookies('operator');
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/hosts/local/games',
        headers: { cookie: operator, ...CSRF },
        payload: {
          templateId: 'minecraft-paper',
          displayName: 'Family server',
          eulaAccepted: true,
          limits: { cpus: 2, memoryMb: 4096 },
          gamePort: 25570,
        },
      });
      expect(response.statusCode).toBe(201);
      const body = response.json();
      expect(body.state).toBe('starting');
      await settle(body.jobId);

      const dir = join(stacksDir, 'game-family-server');
      expect(existsSync(join(dir, 'data'))).toBe(true);
      const compose = readFileSync(join(dir, 'compose.yaml'), 'utf8');
      // The RCON password never lands in the world-readable compose file.
      expect(compose).toContain('${RCON_PASSWORD}');
      expect(compose).toContain('127.0.0.1:25571:25575/tcp');
      const env = readFileSync(join(dir, '.env'), 'utf8');
      expect(env).toMatch(/^RCON_PASSWORD=.+$/m);

      const game = test.db.select().from(gamesTable).all()[0]!;
      expect(game.rconHost).toBe('127.0.0.1');
      expect(game.rconPort).toBe(25571);
      expect(game.rconSecret).not.toBeNull();
      expect(game.rconSecret).not.toContain(env.split('=')[1]!.trim());
    });
  });

  it('refuses a second game on the same port', async () => {
    const taken = new Set<number>();
    const agent: AgentClient = {
      ...fakeAgent,
      async listeningPorts() {
        return [...taken].map((port) => ({ port, proto: 'tcp' as const }));
      },
      async gameRcon() {
        return '';
      },
    };
    await withGames(
      async ({ createGame }) => {
        expect((await createGame({ gamePort: 25580 })).status).toBe(201);
        taken.add(25580);
        const second = await createGame({ displayName: 'Second', gamePort: 25580 });
        expect(second.status).toBe(422);
        expect('error' in second.body && second.body.error.code).toBe('GAME_INVALID');
        expect('error' in second.body && second.body.error.message).toContain('25580');
      },
      { agent },
    );
  });

  it('requires the EULA and a name, in plain words', async () => {
    await withGames(async ({ createGame }) => {
      const noEula = await createGame({ eulaAccepted: false });
      expect(noEula.status).toBe(400);
      const blank = await createGame({ displayName: '   ' });
      expect(blank.status).toBe(400);
    });
  });

  it('shows the detail with ports, and refuses a console while stopped', async () => {
    await withGames(async ({ app, cookies, createGame }) => {
      const created = await createGame({ gamePort: 25590 });
      const viewer = await cookies('viewer');
      const detail = await app.inject({
        url: `/api/v1/games/${okBody(created).gameId}`,
        headers: { cookie: viewer },
      });
      expect(detail.statusCode).toBe(200);
      const body = detail.json();
      expect(body.name).toBe('Family server');
      expect(body.ports).toEqual([
        { name: 'game', container: 25565, protocol: 'tcp', host: 25590 },
        { name: 'rcon', container: 25575, protocol: 'tcp', host: null },
      ]);

      const command = await app.inject({
        method: 'POST',
        url: `/api/v1/games/${okBody(created).gameId}/command`,
        headers: { cookie: await cookies('operator'), ...CSRF },
        payload: { command: 'list' },
      });
      expect(command.statusCode).toBe(422);
      expect(command.json().error.message).toContain('Start the server');
    });
  });

  it('saves before stopping, through the console', { timeout: 20_000 }, async () => {
    await withGames(async ({ app, cookies, createGame, test, rcon, settle }) => {
      const created = await createGame({ gamePort: 25600 });
      await settle(okBody(created).jobId!);
      // Pretend the container came up: the apps row is what the service reads.
      const stack = test.db.select().from(stacksTable).all()[0]!;
      test.db
        .insert(appsTable)
        .values({
          id: 'a'.repeat(64),
          hostId: LOCAL_HOST_ID,
          stackId: stack.id,
          name: `hearth-${stack.name}`,
          image: 'itzg/minecraft-server:java25',
          state: 'running',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        })
        .run();

      const stop = await app.inject({
        method: 'POST',
        url: `/api/v1/games/${okBody(created).gameId}/stop`,
        headers: { cookie: await cookies('operator'), ...CSRF },
      });
      expect(stop.statusCode).toBe(200);
      expect(rcon.map((call) => call.command)).toEqual(['save-all flush']);
    });
  });

  it('enforces roles and CSRF on game mutations', async () => {
    await withGames(async ({ app, cookies, createGame }) => {
      const created = await createGame();
      const id = okBody(created).gameId;
      const viewer = await cookies('viewer');
      const operator = await cookies('operator');

      const noCsrf = await app.inject({
        method: 'POST',
        url: `/api/v1/games/${id}/start`,
        headers: { cookie: operator },
      });
      expect(noCsrf.statusCode).toBe(403);

      const viewerStart = await app.inject({
        method: 'POST',
        url: `/api/v1/games/${id}/start`,
        headers: { cookie: viewer, ...CSRF },
      });
      expect(viewerStart.statusCode).toBe(403);

      const operatorDelete = await app.inject({
        method: 'DELETE',
        url: `/api/v1/games/${id}`,
        headers: { cookie: operator, ...CSRF },
        payload: { confirm: true, confirmText: 'Family server', deleteData: false },
      });
      expect(operatorDelete.statusCode).toBe(403);
    });
  });

  it('deletes a game as an admin, keeping the data folder', async () => {
    await withGames(async ({ app, cookies, createGame, stacksDir }) => {
      const created = await createGame();
      const admin = await cookies('admin');
      const wrong = await app.inject({
        method: 'DELETE',
        url: `/api/v1/games/${okBody(created).gameId}`,
        headers: { cookie: admin, ...CSRF },
        payload: { confirm: true, confirmText: 'not the name', deleteData: false },
      });
      expect(wrong.statusCode).toBe(422);

      const response = await app.inject({
        method: 'DELETE',
        url: `/api/v1/games/${okBody(created).gameId}`,
        headers: { cookie: admin, ...CSRF },
        payload: { confirm: true, confirmText: 'Family server', deleteData: false },
      });
      expect(response.statusCode).toBe(200);
      const folders = readdirSync(stacksDir);
      expect(folders).toEqual(['game-family-server']);
      expect(existsSync(join(stacksDir, 'game-family-server', 'data'))).toBe(true);
    });
  });

  it('answers 404 for a game that does not exist', async () => {
    await withGames(async ({ app, cookies }) => {
      const response = await app.inject({
        url: '/api/v1/games/nope',
        headers: { cookie: await cookies('viewer') },
      });
      expect(response.statusCode).toBe(404);
      expect(response.json().error.code).toBe('GAME_NOT_FOUND');
    });
  });

  it('lets a viewer watch the console but not type into it', async () => {
    await withGames(async ({ cookies, createGame, markRunning, rcon, origin, test }) => {
      const id = okBody(await createGame({ gamePort: 25700 })).gameId;
      await markRunning();
      const viewer = openConsole(origin, await cookies('viewer'), id);
      expect(await viewer.next()).toMatchObject({ t: 'ready', mode: 'rcon' });
      viewer.send({ t: 'command', d: 'op stranger' });
      expect(await viewer.next()).toMatchObject({
        t: 'error',
        code: 'FORBIDDEN',
        message: expect.stringContaining('cannot type into it'),
      });

      const operator = openConsole(origin, await cookies('operator'), id);
      expect(await operator.next()).toMatchObject({ t: 'ready' });
      operator.send({ t: 'command', d: 'say hello there' });
      expect(await operator.next()).toMatchObject({ t: 'out' });
      // Only the operator's command reached the game.
      expect(rcon.map((call) => call.command)).toEqual(['say hello there']);
      // The audit row holds the command's first word, never its arguments.
      const rows = test.db
        .select()
        .from(auditLog)
        .all()
        .filter((row) => row.action === 'game.command');
      expect(rows).toHaveLength(1);
      expect(rows[0]!.detail).toBe(JSON.stringify({ gameId: id, verb: 'say' }));
      viewer.close();
      operator.close();
    });
  });

  it('ignores a command frame that is empty, too long, or malformed', async () => {
    await withGames(async ({ cookies, createGame, markRunning, rcon, origin }) => {
      const id = okBody(await createGame({ gamePort: 25701 })).gameId;
      await markRunning();
      const socket = openConsole(origin, await cookies('operator'), id);
      expect(await socket.next()).toMatchObject({ t: 'ready' });
      socket.send({ t: 'command', d: '' });
      socket.send({ t: 'command', d: 'x'.repeat(1001) });
      socket.send({ t: 'command' });
      socket.send('this is not json');
      socket.send({ t: 'unknown', d: 'list' });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(rcon).toEqual([]);
      // The stream is still usable afterwards.
      socket.send({ t: 'command', d: 'list' });
      expect(await socket.next()).toMatchObject({ t: 'out' });
      socket.close();
    });
  });

  it('limits console commands and file changes per game', { timeout: 20_000 }, async () => {
    await withGames(
      async ({ app, cookies, createGame, markRunning, origin }) => {
        const id = okBody(await createGame({ gamePort: 25702 })).gameId;
        await markRunning();
        const operator = await cookies('operator');
        const command = () =>
          app.inject({
            method: 'POST',
            url: `/api/v1/games/${id}/command`,
            headers: { cookie: operator, ...CSRF },
            payload: { command: 'list' },
          });
        expect((await command()).statusCode).toBe(200);
        expect((await command()).statusCode).toBe(200);
        const third = await command();
        expect(third.statusCode).toBe(429);
        expect(third.json().error.message).toBe('Too many changes at once. Wait a moment.');
        expect(Number(third.headers['retry-after'])).toBeGreaterThan(0);

        const socket = openConsole(origin, operator, id);
        expect(await socket.next()).toMatchObject({ t: 'ready' });
        socket.send({ t: 'command', d: 'list' });
        expect(await socket.next()).toMatchObject({ t: 'error', code: 'RATE_LIMITED' });
        socket.close();

        const save = (path: string) =>
          app.inject({
            method: 'PUT',
            url: `/api/v1/games/${id}/files/content`,
            headers: { cookie: operator, ...CSRF },
            payload: { path, content: 'x' },
          });
        for (let i = 0; i < 20; i += 1) expect((await save(`notes-${i}.txt`)).statusCode).toBe(200);
        const tooMany = await save('notes-20.txt');
        expect(tooMany.statusCode).toBe(429);
        const waitSeconds = Number(tooMany.headers['retry-after']);
        expect(waitSeconds).toBeGreaterThan(0);
        expect(waitSeconds).toBeLessThanOrEqual(60);
      },
      { commandLimit: 2 },
    );
  });

  it(
    'saves a file of up to 2 MiB, and says so plainly above that',
    { timeout: 20_000 },
    async () => {
      await withGames(async ({ app, cookies, createGame }) => {
        const id = okBody(await createGame({ gamePort: 25703 })).gameId;
        const operator = await cookies('operator');
        const save = (size: number) =>
          app.inject({
            method: 'PUT',
            url: `/api/v1/games/${id}/files/content`,
            headers: { cookie: operator, ...CSRF },
            payload: { path: 'world.txt', content: 'a'.repeat(size) },
          });
        expect((await save(1536 * 1024)).statusCode).toBe(200);
        const tooBig = await save(6 * 1024 * 1024);
        expect(tooBig.statusCode).toBe(413);
        expect(tooBig.json().error.code).toBe('TOO_LARGE');
      });
    },
  );

  it('changes settings only in the files the template declares', async () => {
    await withGames(async ({ app, cookies, createGame, configWrites }) => {
      const id = okBody(await createGame({ gamePort: 25704 })).gameId;
      const operator = await cookies('operator');
      const put = (path: string) =>
        app.inject({
          method: 'PUT',
          url: `/api/v1/games/${id}/config`,
          headers: { cookie: operator, ...CSRF },
          payload: { path, values: { 'max-players': '5' } },
        });
      expect((await put('server.properties')).statusCode).toBe(200);
      // An undeclared path used to be written with the first file's format.
      const other = await put('world/level.dat');
      expect(other.statusCode).toBe(422);
      expect(other.json().error.message).toMatch(/Files tab/);
      expect(configWrites.map((call) => call.path)).toEqual(['server.properties']);
    });
  });

  it('refuses to delete a game’s stack from the stack list', async () => {
    await withGames(async ({ app, cookies, createGame, test }) => {
      const id = okBody(await createGame({ gamePort: 25705 })).gameId;
      const game = test.db.select().from(gamesTable).where(eq(gamesTable.id, id)).get()!;
      const response = await app.inject({
        method: 'DELETE',
        url: `/api/v1/stacks/${game.stackId}`,
        headers: { cookie: await cookies('admin'), ...CSRF },
        payload: { confirm: true, deleteFiles: false },
      });
      expect(response.statusCode).toBe(409);
      expect(response.json().error.code).toBe('STACK_HAS_GAME');
      const stillThere = await app.inject({
        url: `/api/v1/games/${id}`,
        headers: { cookie: await cookies('viewer') },
      });
      expect(stillThere.statusCode).toBe(200);
    });
  });

  it('refuses a game whose console port is taken, and leaves nothing behind', async () => {
    const agent: AgentClient = {
      ...fakeAgent,
      async listeningPorts() {
        return [{ port: 25711, proto: 'tcp' }];
      },
    };
    await withGames(
      async ({ createGame, stacksDir, test }) => {
        const created = await createGame({ gamePort: 25710 });
        expect(created.status).toBe(422);
        expect('error' in created.body && created.body.error.message).toContain('25711');
        expect(readdirSync(stacksDir)).toEqual([]);
        expect(test.db.select().from(stacksTable).all()).toEqual([]);
      },
      { agent },
    );
  });

  it('refuses limits above what the machine has', async () => {
    await withGames(async ({ createGame, stacksDir }) => {
      const created = await createGame({ gamePort: 25712, limits: { cpus: 16, memoryMb: 4096 } });
      expect(created.status).toBe(422);
      expect('error' in created.body && created.body.error.message).toMatch(/at most 8/);
      const huge = await createGame({ gamePort: 25713, limits: { cpus: 2, memoryMb: 15_000 } });
      expect(huge.status).toBe(422);
      expect('error' in huge.body && huge.body.error.message).toMatch(/Leave 2 GB/);
      expect(readdirSync(stacksDir)).toEqual([]);
    });
  });

  it(
    'saves before a restart too, and reports a stop as "stopping"',
    { timeout: 30_000 },
    async () => {
      await withGames(async ({ app, cookies, createGame, markRunning, settle, rcon, events }) => {
        const id = okBody(await createGame({ gamePort: 25714 })).gameId;
        await markRunning();
        const states: string[] = [];
        const unsubscribe = events.subscribe(null, (event) => {
          if (event.type === 'game.state' && event.gameId === id) states.push(event.state);
        });
        const operator = await cookies('operator');
        const act = (verb: string) =>
          app.inject({
            method: 'POST',
            url: `/api/v1/games/${id}/${verb}`,
            headers: { cookie: operator, ...CSRF },
          });

        const restart = await act('restart');
        expect(restart.statusCode).toBe(200);
        await settle(restart.json().jobId!);
        expect(rcon.map((call) => call.command)).toEqual(['save-all flush']);

        const stop = await act('stop');
        expect(stop.statusCode).toBe(200);
        await settle(stop.json().jobId!);
        expect(rcon.map((call) => call.command)).toEqual(['save-all flush', 'save-all flush']);
        unsubscribe();
        expect(states.slice(-2)).toEqual(['starting', 'stopping']);
      });
    },
  );

  it(
    'changes limits, but never over a compose file someone edited',
    { timeout: 20_000 },
    async () => {
      await withGames(async ({ app, cookies, createGame, settle, stacksDir, test }) => {
        const id = okBody(
          await createGame({ gamePort: 25715, limits: { cpus: 1.3, memoryMb: 2048 } }),
        ).gameId;
        // What is stored is what the compose file was written with, rounded.
        const stored = () =>
          test.db.select().from(gamesTable).where(eq(gamesTable.id, id)).get()!.limitsJson;
        expect(JSON.parse(stored()!)).toEqual({ cpus: 1.5, memoryMb: 2048 });

        const operator = await cookies('operator');
        const change = (limits: { cpus: number; memoryMb: number }) =>
          app.inject({
            method: 'POST',
            url: `/api/v1/games/${id}/limits`,
            headers: { cookie: operator, ...CSRF },
            payload: { limits },
          });
        const changed = await change({ cpus: 2, memoryMb: 4096 });
        expect(changed.statusCode).toBe(200);
        await settle(changed.json().jobId!);
        const file = join(stacksDir, 'game-family-server', 'compose.yaml');
        const text = readFileSync(file, 'utf8');
        expect(text).toContain('mem_limit: 4096M');
        expect(text).toContain('RCON_PASSWORD: ${RCON_PASSWORD}');
        expect(JSON.parse(stored()!)).toEqual({ cpus: 2, memoryMb: 4096 });

        // A note someone added by hand is worth more than a slider.
        writeFileSync(file, `${text}# my own note\n`);
        const refused = await change({ cpus: 2, memoryMb: 3072 });
        expect(refused.statusCode).toBe(422);
        expect(refused.json().error.message).toMatch(/edited by hand/);
        expect(readFileSync(file, 'utf8')).toContain('# my own note');
        expect(readFileSync(file, 'utf8')).toContain('mem_limit: 4096M');
      });
    },
  );

  it('removes the compose file with the game, so the folder does not come back as a stack', async () => {
    await withGames(async ({ app, cookies, createGame, stacksDir, test }) => {
      const id = okBody(await createGame({ gamePort: 25716 })).gameId;
      const response = await app.inject({
        method: 'DELETE',
        url: `/api/v1/games/${id}`,
        headers: { cookie: await cookies('admin'), ...CSRF },
        payload: { confirm: true, confirmText: 'Family server', deleteData: false },
      });
      expect(response.statusCode).toBe(200);
      const dir = join(stacksDir, 'game-family-server');
      expect(existsSync(join(dir, 'compose.yaml'))).toBe(false);
      expect(existsSync(join(dir, '.env'))).toBe(false);
      expect(existsSync(join(dir, 'data'))).toBe(true);
      // A fresh scan must not turn the leftover folder into a stack again.
      const stacks = await test.ctx.stacks.list();
      expect(stacks).toEqual([]);
    });
  });

  it('backs up, restores, deletes and schedules through the API', async () => {
    const seen: string[] = [];
    const agent: AgentClient = {
      ...fakeAgent,
      async gameRcon() {
        return '';
      },
      async backupCreate() {
        seen.push('create');
        return { path: '/state/backups/game/1.tar.zst', bytes: 1234 };
      },
      async backupPrune(_gameId: string, keep: number) {
        seen.push(`prune:${keep}`);
        return [];
      },
      async backupRestore() {
        seen.push('restore');
        return { previousDataPath: '/stacks/game/data.pre-restore-1' };
      },
      async backupDelete() {
        seen.push('delete');
      },
    };
    await withGames(
      async ({ app, cookies, createGame, markRunning, settle, calls }) => {
        const operator = await cookies('operator');
        const admin = await cookies('admin');
        const id = okBody(await createGame()).gameId;
        await markRunning();

        const created = await app.inject({
          method: 'POST',
          url: `/api/v1/games/${id}/backups`,
          headers: { cookie: operator, ...CSRF },
        });
        expect(created.statusCode).toBe(200);
        const backup = created.json().backup as { id: string; bytes: number };
        expect(backup.bytes).toBe(1234);
        expect(seen).toContain('create');

        const restored = await app.inject({
          method: 'POST',
          url: `/api/v1/games/${id}/backups/${backup.id}/restore`,
          headers: { cookie: admin, ...CSRF },
          payload: { confirm: true },
        });
        expect(restored.statusCode).toBe(200);
        expect(restored.json().previousDataPath).toBe('/stacks/game/data.pre-restore-1');
        expect(seen).toContain('restore');
        // The server was stopped before the archive was unpacked.
        expect(calls.some((call) => call.verb[0] === 'down')).toBe(true);
        await settle(restored.json().jobId);

        const settings = await app.inject({
          method: 'PATCH',
          url: `/api/v1/games/${id}/backup-settings`,
          headers: { cookie: operator, ...CSRF },
          payload: { autoBackup: true, backupKeep: 5, backupHour: 4 },
        });
        expect(settings.statusCode).toBe(200);
        expect(settings.json()).toMatchObject({
          autoBackup: true,
          backupKeep: 5,
          backupHour: 4,
        });

        const deleted = await app.inject({
          method: 'DELETE',
          url: `/api/v1/games/${id}/backups/${backup.id}`,
          headers: { cookie: admin, ...CSRF },
        });
        expect(deleted.statusCode).toBe(200);
        expect(seen).toContain('delete');

        const viewer = await cookies('viewer');
        const refused = await app.inject({
          method: 'POST',
          url: `/api/v1/games/${id}/backups`,
          headers: { cookie: viewer, ...CSRF },
        });
        expect(refused.statusCode).toBe(403);
      },
      { agent },
    );
  }, 30_000);
});

describe('players read from a log', () => {
  it('trusts the server’s own count line over joins and leaves', () => {
    const lines = [
      'Got connection SteamID 76561198000000001',
      'Got connection SteamID 76561198000000002',
      'Closing socket 123',
      'Connections 2 ZDOS:10 sent:1 recv:1',
    ];
    expect(
      playersFromLog(lines, {
        countRegex: 'Connections (\\d+)',
        joinRegex: 'Got connection SteamID',
        leaveRegex: 'Closing socket',
      }),
    ).toMatchObject({ online: 2, estimated: true, names: null, max: null });
  });

  it('counts joins minus leaves when there is no count line yet', () => {
    const lines = ['Got connection SteamID 1', 'Got connection SteamID 2', 'Closing socket 1'];
    expect(
      playersFromLog(lines, {
        joinRegex: 'Got connection SteamID',
        leaveRegex: 'Closing socket',
      }).online,
    ).toBe(1);
  });

  it('never reports a negative or invented number', () => {
    expect(
      playersFromLog(['Closing socket 1'], {
        joinRegex: 'joined',
        leaveRegex: 'Closing socket',
      }).online,
    ).toBe(0);
    const none = playersFromLog(['nothing interesting'], {
      joinRegex: 'joined',
      leaveRegex: 'left',
    });
    expect(none.online).toBeNull();
    expect(none.unknownReason).toBeTruthy();
  });
});

describe('the daily backup hour', () => {
  const hour = 3;
  it('runs in its hour, once a day', () => {
    const midnight = Date.UTC(2026, 0, 2, 0, 0, 0);
    const three = midnight + 3 * 60 * 60 * 1000;
    expect(
      scheduledBackupDue({ hour: 3, backupHour: hour, lastScheduledAt: null, now: three }),
    ).toBe(true);
    expect(
      scheduledBackupDue({ hour: 4, backupHour: hour, lastScheduledAt: null, now: three }),
    ).toBe(false);
    // Already ran an hour ago: wait for tomorrow.
    expect(
      scheduledBackupDue({
        hour: 3,
        backupHour: hour,
        lastScheduledAt: three - 3_600_000,
        now: three,
      }),
    ).toBe(false);
    // Ran yesterday: due again.
    expect(
      scheduledBackupDue({
        hour: 3,
        backupHour: hour,
        lastScheduledAt: three - 24 * 60 * 60 * 1000,
        now: three,
      }),
    ).toBe(true);
  });
});

describe('game route errors', () => {
  it('turns a busy stack and console states into plain refusals', () => {
    const busy = toApiError(new StackBusy());
    expect(busy.status).toBe(409);
    expect(busy.code).toBe('GAME_BUSY');

    const readOnly = toApiError(new GameConsoleReadOnly());
    expect(readOnly.status).toBe(409);
    expect(readOnly.code).toBe('CONSOLE_READ_ONLY');

    const notReady = toApiError(new GameConsoleUnavailable());
    expect(notReady.status).toBe(409);
    expect(notReady.code).toBe('CONSOLE_UNAVAILABLE');
    expect(notReady.message).toMatch(/starting/);
  });
});

describe('file upload and download', () => {
  it('streams a file up and back down through the agent', async () => {
    const uploaded: Buffer[] = [];
    const agent: AgentClient = {
      ...fakeAgent,
      async fsUpload(
        _scope: unknown,
        path: string,
        body: AsyncIterable<Uint8Array>,
        size?: number,
      ) {
        const chunks: Buffer[] = [];
        for await (const chunk of body) chunks.push(Buffer.from(chunk));
        const all = Buffer.concat(chunks);
        expect(path).toBe('saves/world.dat');
        expect(size).toBe(all.length);
        uploaded.push(all);
        return { ok: true };
      },
      async fsDownload(
        _scope: unknown,
        path: string,
        handlers: { onData(d: Buffer): void; onEnd(): void; onError(e: unknown): void },
      ) {
        handlers.onData(Buffer.from('downloaded '));
        handlers.onData(Buffer.from(path));
        handlers.onEnd();
        return { stop() {} };
      },
    };
    await withGames(
      async ({ app, cookies, createGame }) => {
        const id = okBody(await createGame()).gameId;
        const operator = await cookies('operator');
        const up = await app.inject({
          method: 'POST',
          url: `/api/v1/games/${id}/files/upload?path=saves/world.dat`,
          headers: { cookie: operator, ...CSRF, 'content-type': 'application/octet-stream' },
          payload: Buffer.from('world bytes'),
        });
        expect(up.statusCode).toBe(200);
        expect(uploaded[0]?.toString()).toBe('world bytes');

        const down = await app.inject({
          url: `/api/v1/games/${id}/files/download?path=world.dat`,
          headers: { cookie: operator },
        });
        expect(down.statusCode).toBe(200);
        expect(down.headers['content-disposition']).toContain('world.dat');
        expect(down.rawPayload.toString()).toBe('downloaded world.dat');

        const viewer = await cookies('viewer');
        const refused = await app.inject({
          method: 'POST',
          url: `/api/v1/games/${id}/files/upload?path=x`,
          headers: { cookie: viewer, ...CSRF, 'content-type': 'application/octet-stream' },
          payload: Buffer.from('nope'),
        });
        expect(refused.statusCode).toBe(403);
      },
      { agent },
    );
  });
});
