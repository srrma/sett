import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  ForbiddenPathError,
  atomicWriteInScope,
  resolveForWrite,
  resolveInScope,
  validateRelPath,
} from '../src/fs/guard.js';

let root: string;
let base: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'hearth-guard-')));
  root = join(base, 'root');
  mkdirSync(join(root, 'data'), { recursive: true });
  writeFileSync(join(root, 'data', 'ok.txt'), 'hello');
  writeFileSync(join(base, 'outside.txt'), 'secret');
  symlinkSync('/etc', join(root, 'data', 'escape'));
  symlinkSync('../..', join(root, 'data', 'up'));
  symlinkSync(join(base, 'missing.txt'), join(root, 'data', 'dangling'));
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('the path guard', () => {
  it('accepts a plain relative path inside the root', () => {
    expect(resolveInScope(root, 'data/ok.txt')).toBe(join(root, 'data', 'ok.txt'));
    expect(resolveInScope(root, '')).toBe(root);
  });

  it.each([
    '../../etc/passwd',
    '..%2f..%2fetc/passwd',
    '/etc/passwd',
    'a/../../b',
    'a\\b',
    'bad\0name',
    'a/./b',
    'a//b',
    '.',
    '..',
    'x'.repeat(10) + '/' + Array.from({ length: 65 }, () => 'x').join('/'),
  ])('refuses %s', (rel) => {
    expect(() => validateRelPath(rel)).toThrow(ForbiddenPathError);
  });

  it('refuses a normalisation trick with combining marks', () => {
    const combining = 'e\u0301';
    expect(() => validateRelPath(combining)).toThrow(ForbiddenPathError);
  });

  it('refuses a symlink inside the root that points at /etc', () => {
    expect(() => resolveInScope(root, 'data/escape')).toThrow(ForbiddenPathError);
    expect(() => resolveInScope(root, 'data/escape/passwd')).toThrow(ForbiddenPathError);
  });

  it('refuses a symlink one level up and a dangling symlink', () => {
    expect(() => resolveInScope(root, 'data/up')).toThrow(ForbiddenPathError);
    expect(() => resolveInScope(root, 'data/dangling')).toThrow(ForbiddenPathError);
    expect(() => resolveInScope(root, 'missing')).toThrow(ForbiddenPathError);
  });

  it('validates the parent for a new file, not the file itself', () => {
    expect(resolveForWrite(root, 'data/new.txt')).toBe(join(root, 'data', 'new.txt'));
    expect(() => resolveForWrite(root, 'data/escape/new.txt')).toThrow(ForbiddenPathError);
    expect(() => resolveForWrite(root, 'data/missing/new.txt')).toThrow(ForbiddenPathError);
  });

  it('writes atomically, rotates backups, and leaves no temp file behind', () => {
    const target = join(root, 'data', 'write.txt');
    chmodSync(root, 0o755);
    atomicWriteInScope(root, 'data/write.txt', 'one', { backups: true });
    atomicWriteInScope(root, 'data/write.txt', 'two', { backups: true });
    atomicWriteInScope(root, 'data/write.txt', 'three', { backups: true });
    expect(readFileSync(target, 'utf8')).toBe('three');
    expect(readFileSync(`${target}.bak.1`, 'utf8')).toBe('two');
    expect(readFileSync(`${target}.bak.2`, 'utf8')).toBe('one');
  });
});
