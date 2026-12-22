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
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createLogDecoder, MAX_LINE_CHARS } from '../src/docker/demux.js';
import { mapDetail, mapStats } from '../src/docker/map.js';
import { MAX_READ_BYTES, readFile, rename, upload, writeFile } from '../src/files-ops.js';
import {
  backupDir,
  backupSpaceCheck,
  createBackup,
  deleteBackupFile,
  extractBackup,
  restoreBackup,
} from '../src/games/backup.js';
import { parseProperties, updateProperties } from '../src/games/config-document.js';
import { atomicWriteInScope, ForbiddenPathError } from '../src/fs/guard.js';
import { createChannelMux, createRpcDispatcher, RPC_ERROR_CODES, RpcFailure } from '../src/rpc.js';
import { createAgentRuntime } from '../src/runtime.js';

let dir: string;
let root: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'hearth-files-safety-')));
  mkdirSync(join(dir, 'stacks', 'world', 'data'), { recursive: true });
  mkdirSync(join(dir, 'state'));
  root = realpathSync(join(dir, 'stacks', 'world', 'data'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The runtime as the hub reaches it: a scope and a path, nothing else. */
function call(method: string, params: Record<string, unknown>): Promise<unknown> {
  const runtime = createAgentRuntime({
    collector: {} as never,
    docker: {} as never,
    listeningPorts: async () => [],
    stacksDir: join(dir, 'stacks'),
    dataDir: join(dir, 'state'),
    stackForGame: (gameId) => (gameId === 'g1' ? { name: 'world' } : null),
  });
  const handler = runtime.handlers[method];
  if (!handler) throw new Error(`no handler for ${method}`);
  const context = {
    requestId: 1,
    signal: new AbortController().signal,
    channels: {
      open: () => {
        throw new Error('no channels in this test');
      },
    },
    notify: () => undefined,
  } as unknown as Parameters<typeof handler>[1];
  return Promise.resolve(handler({ scope: { kind: 'game', gameId: 'g1' }, ...params }, context));
}

describe('file operations stay inside the data folder and say why they refuse', () => {
  it('reads no more than the limit of a large file', () => {
    writeFileSync(join(root, 'big.log'), 'a'.repeat(3 * 1024 * 1024));
    const file = readFile({ root }, 'big.log', 1024);
    expect(file.content).toHaveLength(1024);
    expect(file.truncated).toBe(true);
    expect(file.size).toBe(3 * 1024 * 1024);
    // The default limit is the documented 2 MiB.
    expect(readFile({ root }, 'big.log').content).toHaveLength(MAX_READ_BYTES);
    expect(readFile({ root }, 'big.log').truncated).toBe(true);
  });

  it('reports a backup only when there was a file to keep', () => {
    mkdirSync(join(root, 'config'));
    expect(writeFile({ root }, 'config/new.txt', 'one', { createBackup: true })).toEqual({
      ok: true,
      backupPath: undefined,
    });
    // The path is relative to the data folder, as every path the page uses.
    expect(writeFile({ root }, 'config/new.txt', 'two', { createBackup: true })).toEqual({
      ok: true,
      backupPath: 'config/new.txt.bak.1',
    });
    expect(readFileSync(join(root, 'config', 'new.txt.bak.1'), 'utf8')).toBe('one');
  });

  it('never replaces a folder with a file', () => {
    mkdirSync(join(root, 'world'));
    writeFileSync(join(root, 'world', 'level.dat'), 'keep');
    expect(() => atomicWriteInScope(root, 'world', 'text', { backups: true })).toThrow(
      /folder with that name/,
    );
    expect(statSync(join(root, 'world')).isDirectory()).toBe(true);
    expect(readFileSync(join(root, 'world', 'level.dat'), 'utf8')).toBe('keep');
    expect(existsSync(join(root, 'world.bak.1'))).toBe(false);
  });

  it('does not rename over an existing name', () => {
    writeFileSync(join(root, 'a.txt'), 'a');
    writeFileSync(join(root, 'b.txt'), 'b');
    expect(() => rename({ root }, 'a.txt', 'b.txt')).toThrow(/already there/);
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('a');
    expect(readFileSync(join(root, 'b.txt'), 'utf8')).toBe('b');
    rename({ root }, 'a.txt', 'c.txt');
    expect(existsSync(join(root, 'c.txt'))).toBe(true);
  });

  it('refuses to stage an upload through a planted link', async () => {
    const outside = join(dir, 'outside');
    mkdirSync(outside);
    // The game can write inside its data folder, so it (or a plugin) can make this link.
    symlinkSync(outside, join(root, '.hearth-tmp'));
    await expect(upload({ root }, 'notes.txt', Readable.from(['hello']))).rejects.toThrow(
      ForbiddenPathError,
    );
    expect(readdirSync(outside)).toEqual([]);
    expect(existsSync(join(root, 'notes.txt'))).toBe(false);
  });

  it('stages an upload in a real folder inside the scope and leaves no temp file', async () => {
    const result = await upload({ root }, 'notes.txt', Readable.from(['hello', ' world']));
    expect(result).toEqual({ bytes: 11 });
    expect(readFileSync(join(root, 'notes.txt'), 'utf8')).toBe('hello world');
    expect(statSync(join(root, '.hearth-tmp')).isDirectory()).toBe(true);
    expect(readdirSync(join(root, '.hearth-tmp'))).toEqual([]);
  });

  it('gives a missing or forbidden path its own code and a sentence, never a host path', async () => {
    // A path that is not there is refused like one that escapes: the guard
    // cannot tell a missing file from a link to a missing file outside.
    const missing = await call('fs.read', { path: 'nope.txt' }).catch((error: unknown) => error);
    expect(missing).toMatchObject({ code: RPC_ERROR_CODES.FORBIDDEN });
    expect((missing as Error).message).not.toContain(dir);
    const forbidden = await call('fs.read', { path: '../secret' }).catch((error: unknown) => error);
    expect(forbidden).toMatchObject({ code: RPC_ERROR_CODES.FORBIDDEN });
    expect((forbidden as Error).message).not.toContain(dir);
    // The data folder itself can be listed, but it is not a file.
    await expect(call('fs.read', { path: '' })).rejects.toMatchObject({
      message: 'That is not a file.',
    });
    writeFileSync(join(root, 'a.txt'), 'a');
    writeFileSync(join(root, 'b.txt'), 'b');
    await expect(call('fs.rename', { path: 'a.txt', to: 'b.txt' })).rejects.toMatchObject({
      code: RPC_ERROR_CODES.CONFLICT,
      message: 'Something is already there with that name.',
    });
    mkdirSync(join(root, 'full'));
    writeFileSync(join(root, 'full', 'keep.txt'), 'keep');
    await expect(call('fs.delete', { path: 'full' })).rejects.toMatchObject({
      code: RPC_ERROR_CODES.CONFLICT,
      message: 'That folder is not empty.',
    });
    await expect(call('fs.mkdir', { path: 'full' })).rejects.toMatchObject({
      code: RPC_ERROR_CODES.CONFLICT,
      message: 'Something is already there with that name.',
    });
    expect(existsSync(join(root, 'full', 'keep.txt'))).toBe(true);
  });

  it('refuses to edit a binary or a truncated file as settings', async () => {
    writeFileSync(join(root, 'level.dat'), Buffer.alloc(64, 0));
    await expect(
      call('game.config.write', { path: 'level.dat', format: 'properties', values: { a: '1' } }),
    ).rejects.toMatchObject({ code: RPC_ERROR_CODES.INVALID_PARAMS, message: /not a text file/ });
    writeFileSync(join(root, 'huge.properties'), `a=1\n#${'x'.repeat(3 * 1024 * 1024)}`);
    await expect(
      call('game.config.write', {
        path: 'huge.properties',
        format: 'properties',
        values: { a: '2' },
      }),
    ).rejects.toMatchObject({ message: /too large/ });
    // The files were not touched.
    expect(readFileSync(join(root, 'level.dat')).equals(Buffer.alloc(64, 0))).toBe(true);
  });

  it('saves settings as text and keeps the rest of the file', async () => {
    writeFileSync(join(root, 'server.properties'), '# a comment\nmax-players=20\nmotd=hi\n');
    await call('game.config.write', {
      path: 'server.properties',
      format: 'properties',
      values: { 'max-players': '5', 'new-key': 'yes' },
    });
    expect(readFileSync(join(root, 'server.properties'), 'utf8')).toBe(
      '# a comment\nmax-players=5\nmotd=hi\nnew-key=yes\n',
    );
    expect(existsSync(join(root, 'server.properties.bak.1'))).toBe(true);
  });

  it('refuses a setting value with a line break in it', async () => {
    writeFileSync(join(root, 'server.properties'), 'max-players=20\n');
    const result = await call('game.config.write', {
      path: 'server.properties',
      format: 'properties',
      values: { 'max-players': '5\nop-allow=true' },
    }).catch((error: unknown) => error);
    expect(result).toBeInstanceOf(RpcFailure);
    expect(result).toMatchObject({ code: RPC_ERROR_CODES.INVALID_PARAMS, message: /line break/ });
    expect(readFileSync(join(root, 'server.properties'), 'utf8')).toBe('max-players=20\n');
    expect(() => updateProperties(parseProperties('a=1\n'), { 'b=x': '1' })).toThrow(/name cannot/);
  });
});

describe('the numbers the agent reports', () => {
  it('treats a memory limit equal to the machine as no limit', () => {
    // cgroup v2 reports the host total for a container without a limit.
    expect(mapStats({ memory_stats: { usage: 100, limit: 8000 } }, 1, 8000).memLimit).toBeNull();
    expect(mapStats({ memory_stats: { usage: 100, limit: 16_000 } }, 1, 8000).memLimit).toBeNull();
    expect(mapStats({ memory_stats: { usage: 100, limit: 4000 } }, 1, 8000).memLimit).toBe(4000);
    // Without knowing the machine, the old rule holds.
    expect(mapStats({ memory_stats: { usage: 100, limit: 8000 } }, 1).memLimit).toBe(8000);
  });

  it('reports a binding without a host port as no port, not as port 0', () => {
    const detail = mapDetail({
      Id: 'x',
      Name: '/x',
      Image: 'img',
      State: { Status: 'running' },
      NetworkSettings: { Ports: { '80/tcp': [{ HostIp: '0.0.0.0', HostPort: '' }] } },
    });
    expect(detail.ports).toEqual([{ privatePort: 80, publicPort: null, type: 'tcp' }]);
  });

  it('cuts output that never has a newline into lines', () => {
    const lines: string[] = [];
    const decoder = createLogDecoder(true, (line) => lines.push(line.text));
    decoder.push(Buffer.from('x'.repeat(MAX_LINE_CHARS * 3 + 10)));
    expect(lines.map((line) => line.length)).toEqual([
      MAX_LINE_CHARS,
      MAX_LINE_CHARS,
      MAX_LINE_CHARS,
    ]);
    decoder.end();
    expect(lines.at(-1)).toHaveLength(10);
  });

  it('refuses a game id that is used as part of a path', () => {
    expect(backupDir(join(dir, 'state'), 'g1')).toBe(join(dir, 'state', 'backups', 'g1'));
    expect(() => backupDir(join(dir, 'state'), '../../etc')).toThrow(/not a game id/);
    expect(() => backupDir(join(dir, 'state'), '')).toThrow(/not a game id/);
  });

  it('refuses a backup that would not fit on the disk', () => {
    const free = 100 * 1024 * 1024;
    expect(backupSpaceCheck(0, free).ok).toBe(true);
    expect(backupSpaceCheck(10 * 1024 * 1024, free).ok).toBe(true);
    expect(backupSpaceCheck(90 * 1024 * 1024, free).ok).toBe(false);
  });

  it('writes and restores a real compressed archive without an external zstd', async () => {
    const source = join(dir, 'world');
    mkdirSync(join(source, 'region'), { recursive: true });
    writeFileSync(join(source, 'level.dat'), 'world data');
    writeFileSync(join(source, 'region', 'r.0.0.mca'), 'chunk');
    const created = await createBackup({
      dataDir: join(dir, 'state'),
      gameId: 'g1',
      sourceDir: source,
      now: () => 5,
    });
    expect(created.path).toBe(join(dir, 'state', 'backups', 'g1', '5.tar.zst'));
    expect(created.bytes).toBeGreaterThan(0);
    const target = join(dir, 'restored');
    await extractBackup({ archivePath: created.path, targetDir: target });
    expect(readFileSync(join(target, 'level.dat'), 'utf8')).toBe('world data');
    expect(readFileSync(join(target, 'region', 'r.0.0.mca'), 'utf8')).toBe('chunk');
  });

  it('unpacks beside the data, keeps the old folder, and swaps only on success', async () => {
    const data = join(dir, 'stack', 'data');
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, 'world.dat'), 'old');
    const backupRoot = join(dir, 'state', 'backups', 'g1');
    mkdirSync(backupRoot, { recursive: true });
    const archive = join(backupRoot, '1.tar.zst');
    writeFileSync(archive, 'not really an archive');

    const result = await restoreBackup({
      archivePath: archive,
      targetDir: data,
      now: () => 42,
      extract: async ({ targetDir }) => {
        mkdirSync(targetDir, { recursive: true });
        writeFileSync(join(targetDir, 'world.dat'), 'new');
      },
    });
    expect(result.previousDataPath).toBe(`${data}.pre-restore-42`);
    expect(readFileSync(join(data, 'world.dat'), 'utf8')).toBe('new');
    expect(readFileSync(join(result.previousDataPath!, 'world.dat'), 'utf8')).toBe('old');

    // A failed unpack leaves the world exactly where it was, and no staging.
    await expect(
      restoreBackup({
        archivePath: archive,
        targetDir: data,
        now: () => 43,
        extract: async ({ targetDir }) => {
          mkdirSync(targetDir, { recursive: true });
          throw new Error('bad archive');
        },
      }),
    ).rejects.toThrow('bad archive');
    expect(readFileSync(join(data, 'world.dat'), 'utf8')).toBe('new');
    expect(existsSync(`${data}.restore-43`)).toBe(false);

    deleteBackupFile(join(dir, 'state'), 'g1', archive);
    expect(existsSync(archive)).toBe(false);
    expect(() => deleteBackupFile(join(dir, 'state'), 'g1', '../passwd')).toThrow(/not a backup/);
  });
});

describe('the JSON-RPC dispatcher', () => {
  it('gives a refused path its own code', async () => {
    const sent: Array<{ id: number; error: { code: number } }> = [];
    const dispatcher = createRpcDispatcher({
      handlers: {
        touch() {
          throw new ForbiddenPathError(
            'That path is outside the part of the disk Hearth may touch.',
          );
        },
      },
      sendText: (text) => sent.push(JSON.parse(text)),
    });
    dispatcher.handleMessage(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'touch' }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sent[0]).toMatchObject({ id: 5, error: { code: RPC_ERROR_CODES.FORBIDDEN } });
    dispatcher.close();
  });

  it('starts what was queued once a timed-out request gives up its place', async () => {
    const sent: Array<{ id: number }> = [];
    const dispatcher = createRpcDispatcher({
      concurrency: 1,
      timeoutMs: 30,
      handlers: {
        slow: () => new Promise(() => undefined),
        quick: async () => 'done',
      },
      sendText: (text) => sent.push(JSON.parse(text)),
    });
    dispatcher.handleMessage(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'slow' }));
    dispatcher.handleMessage(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'quick' }));
    // No further message arrives: the second request must still be answered.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(sent.map((frame) => frame.id)).toEqual([1, 2]);
    dispatcher.close();
  });

  it('releases the channel id of a closed channel', () => {
    const mux = createChannelMux({ sendBinary: () => undefined, sendText: () => undefined });
    const channel = mux.open();
    channel.close(1011, 'unavailable');
    expect(mux.activeCount()).toBe(0);
  });
});

describe('an upload that stops short', () => {
  it('keeps the old file, and writes the new one only when the whole size arrived', async () => {
    const root = join(dir, 'stacks', 'world', 'data');
    writeFileSync(join(root, 'config.txt'), 'old');
    const runtime = createAgentRuntime({
      collector: {} as never,
      docker: {} as never,
      listeningPorts: async () => [],
      stacksDir: join(dir, 'stacks'),
      dataDir: join(dir, 'state'),
      stackForGame: () => ({ name: 'world' }),
    });
    const handler = runtime.handlers['fs.upload'];
    if (!handler) throw new Error('no fs.upload');

    let handed: { onInput?(data: Buffer): void; onEnd?(): void; onClose?(): void } = {};
    let channelId = 1;
    const channel = {
      id: 1,
      isOpen: () => true,
      sendData: () => undefined,
      sendReady: () => undefined,
      sendLine: () => undefined,
      sendInfo: () => undefined,
      sendError: () => undefined,
      sendExit: () => undefined,
      close: () => undefined,
    };
    const context = () =>
      ({
        requestId: 1,
        signal: new AbortController().signal,
        channels: {
          open: (handlers: typeof handed) => {
            handed = handlers;
            channelId += 1;
            return { ...channel, id: channelId };
          },
        },
        notify: () => undefined,
      }) as unknown as Parameters<typeof handler>[1];

    await handler(
      { scope: { kind: 'game', gameId: 'g1' }, path: 'config.txt', size: 10 },
      context(),
    );
    handed.onInput?.(Buffer.from('new'));
    handed.onEnd?.();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(readFileSync(join(root, 'config.txt'), 'utf8')).toBe('old');

    await handler(
      { scope: { kind: 'game', gameId: 'g1' }, path: 'config.txt', size: 3 },
      context(),
    );
    handed.onInput?.(Buffer.from('new'));
    handed.onEnd?.();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(readFileSync(join(root, 'config.txt'), 'utf8')).toBe('new');
  });
});
