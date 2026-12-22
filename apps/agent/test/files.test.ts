import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { execa } from 'execa';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ForbiddenPathError } from '../src/fs/guard.js';
import { createScopeRoot } from '../src/fs/scope.js';
import {
  archiveTypeProblem,
  cleanArchiveName,
  listDir,
  readFile,
  remove,
  unzipArchive,
  writeFile,
} from '../src/files-ops.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hearth-files-'));
  mkdirSync(join(dir, 'stacks', 'world', 'data'), { recursive: true });
  writeFileSync(join(dir, 'stacks', 'world', 'data', 'server.properties'), 'motd=hi\n');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function scopeRoot() {
  return createScopeRoot({
    stacksDir: join(dir, 'stacks'),
    stackForGame: (gameId) => (gameId === 'g1' ? { name: 'world' } : null),
  });
}

describe('file scope', () => {
  it('resolves a game to its data folder', () => {
    const root = scopeRoot()({ kind: 'game', gameId: 'g1' });
    expect(root).toBe(realpathSync(join(dir, 'stacks', 'world', 'data')));
  });

  it('refuses an unknown game', () => {
    expect(() => scopeRoot()({ kind: 'game', gameId: 'nope' })).toThrow(ForbiddenPathError);
  });

  it('accepts a stack name from core when the agent has no database', () => {
    const root = scopeRoot()({ kind: 'game', gameId: 'g1', stackName: 'world' });
    expect(root).toBe(realpathSync(join(dir, 'stacks', 'world', 'data')));
  });

  it('refuses a stack name that is not a plain folder name', () => {
    expect(() => scopeRoot()({ kind: 'game', gameId: 'unknown', stackName: '../etc' })).toThrow(
      ForbiddenPathError,
    );
    expect(() => scopeRoot()({ kind: 'stack', stackName: 'world', sub: '../..' })).toThrow(
      ForbiddenPathError,
    );
  });

  it('refuses a data folder that does not exist', () => {
    rmSync(join(dir, 'stacks', 'world', 'data'), { recursive: true });
    expect(() => scopeRoot()({ kind: 'game', gameId: 'g1' })).toThrow(ForbiddenPathError);
  });
});

describe('file operations', () => {
  const root = () => ({ root: join(dir, 'stacks', 'world', 'data') });

  it('lists, reads and writes inside the data folder', () => {
    const listed = listDir(root(), '');
    expect(listed.map((entry) => entry.name)).toContain('server.properties');
    // Hearth's upload staging is not user content.
    mkdirSync(join(root().root, '.hearth-tmp'), { recursive: true });
    expect(listDir(root(), '').map((entry) => entry.name)).not.toContain('.hearth-tmp');
    const read = readFile(root(), 'server.properties');
    expect(read.content).toBe('motd=hi\n');
    expect(read.binary).toBe(false);
    writeFile(root(), 'settings/x.txt'.replace('settings/', ''), 'hello');
    expect(readFile(root(), 'x.txt').content).toBe('hello');
  });

  it('refuses traversal and an escaping symlink', () => {
    const outside = join(dir, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'secret'), 'no');
    symlinkSync(outside, join(dir, 'stacks', 'world', 'data', 'evil'));
    expect(() => readFile(root(), '../server.properties')).toThrow(ForbiddenPathError);
    expect(() => readFile(root(), 'evil/secret')).toThrow(ForbiddenPathError);
    expect(() => listDir(root(), 'evil')).toThrow(ForbiddenPathError);
  });

  it('marks a binary file as base64 instead of rendering it', () => {
    writeFileSync(join(dir, 'stacks', 'world', 'data', 'world.wld'), Buffer.from([0, 1, 2]));
    const read = readFile(root(), 'world.wld');
    expect(read.binary).toBe(true);
    expect(read.encoding).toBe('base64');
  });

  it('keeps the previous version when asked', () => {
    writeFile(root(), 'server.properties', 'motd=new\n', { createBackup: true });
    expect(readFile(root(), 'server.properties').content).toBe('motd=new\n');
    expect(readFile(root(), 'server.properties.bak.1').content).toBe('motd=hi\n');
  });

  it('deletes files but not the root itself', () => {
    expect(() => remove(root(), '')).toThrow();
    remove(root(), 'server.properties');
    expect(() => statSync(join(dir, 'stacks', 'world', 'data', 'server.properties'))).toThrow();
  });
});

describe('unpacking an archive', () => {
  it('refuses absolute or climbing entry names', () => {
    expect(cleanArchiveName('./world/level.dat')).toBe('world/level.dat');
    expect(cleanArchiveName('world/')).toBe('world');
    expect(cleanArchiveName('./')).toBeNull();
    expect(() => cleanArchiveName('../../etc/passwd')).toThrow(ForbiddenPathError);
    expect(() => cleanArchiveName('/etc/passwd')).toThrow(ForbiddenPathError);
    expect(() => cleanArchiveName('a\\b')).toThrow(ForbiddenPathError);
  });

  it('refuses link and special entries', () => {
    expect(
      archiveTypeProblem(['-rw-r--r-- 0 u g 1 Jan 1 00:00 a', 'drwxr-xr-x 0 u g 0 Jan 1 00:00 d']),
    ).toBeNull();
    expect(archiveTypeProblem(['lrwxrwxrwx 0 u g 4 Jan 1 00:00 escape -> /etc'])).toMatch(/link/);
    expect(archiveTypeProblem(['hrw-r--r-- 0 u g 1 Jan 1 00:00 hard'])).toMatch(/link/);
    expect(archiveTypeProblem(['prw-r--r-- 0 u g 1 Jan 1 00:00 pipe'])).toMatch(/link/);
  });

  it('unpacks a normal archive into the target', async () => {
    const root = scopeRoot()({ kind: 'game', gameId: 'g1' });
    const source = join(dir, 'archive-src');
    mkdirSync(join(source, 'inner'), { recursive: true });
    writeFileSync(join(source, 'inner', 'a.txt'), 'hello');
    await execa('tar', ['-czf', join(root, 'bundle.tgz'), '-C', source, '.']);
    mkdirSync(join(root, 'target'));
    await unzipArchive({ root }, 'bundle.tgz', 'target');
    expect(readFileSync(join(root, 'target', 'inner', 'a.txt'), 'utf8')).toBe('hello');
  });

  it('never writes through a link that is already in the target', async () => {
    const root = scopeRoot()({ kind: 'game', gameId: 'g1' });
    const outside = join(dir, 'outside');
    mkdirSync(outside);
    const source = join(dir, 'archive-src2');
    mkdirSync(join(source, 'escape'), { recursive: true });
    writeFileSync(join(source, 'escape', 'pwned.txt'), 'no');
    await execa('tar', ['-czf', join(root, 'bundle2.tgz'), '-C', source, '.']);
    const target = join(root, 'target2');
    mkdirSync(target);
    // The game itself could have made this link.
    symlinkSync(outside, join(target, 'escape'));
    await unzipArchive({ root }, 'bundle2.tgz', 'target2');
    expect(existsSync(join(outside, 'pwned.txt'))).toBe(false);
    expect(lstatSync(join(target, 'escape')).isDirectory()).toBe(true);
    expect(readFileSync(join(target, 'escape', 'pwned.txt'), 'utf8')).toBe('no');
  });
});
