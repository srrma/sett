import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, sep } from 'node:path';

/**
 * The one path the whole agent uses to decide whether a file may be touched.
 * A game's data folder and a stack directory hold user-controlled names, and a
 * symlink inside one is a plausible accident and a trivial escape.
 */
export class ForbiddenPathError extends Error {
  readonly code = 'FORBIDDEN_PATH';
  constructor(message = 'That path is outside the part of the disk Hearth may touch.') {
    super(message);
    this.name = 'ForbiddenPathError';
  }
}

/** Every relative path from a request goes through these rules before any join. */
export function validateRelPath(rel: string): string {
  if (typeof rel !== 'string' || rel.length === 0) throw new ForbiddenPathError();
  if (rel.length > 4096) throw new ForbiddenPathError();
  if (rel.includes('\0')) throw new ForbiddenPathError();
  if (rel.includes('\\')) throw new ForbiddenPathError();
  if (/%(2e|2f|5c)/i.test(rel)) throw new ForbiddenPathError();
  if (isAbsolute(rel) || rel.startsWith('/')) throw new ForbiddenPathError();
  // Two spellings of the same name must not pass as two different paths.
  if (rel.normalize('NFC') !== rel) throw new ForbiddenPathError();
  const segments = rel.split('/');
  if (segments.length > 64) throw new ForbiddenPathError();
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') throw new ForbiddenPathError();
  }
  return rel;
}

function inside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + sep);
}

/** Resolve an existing path inside a scope root, following symlinks first. */
export function resolveInScope(root: string, rel: string): string {
  const realRoot = realpathSync(root);
  const cleaned = rel === '' || rel === '.' ? '' : validateRelPath(rel);
  const joined = cleaned ? join(realRoot, normalize(cleaned)) : realRoot;
  let real: string;
  try {
    real = realpathSync(joined);
  } catch {
    // A symlink pointing outside the root can still resolve to a missing target.
    throw new ForbiddenPathError();
  }
  if (!inside(realRoot, real)) throw new ForbiddenPathError();
  if (real !== realRoot && !real.startsWith(realRoot + sep)) throw new ForbiddenPathError();
  return real;
}

/**
 * Where a not-yet-existing file may be created: the parent must resolve inside
 * the root and the final name must be a single validated segment. Never
 * realpath a path that is about to be created.
 */
export function resolveForWrite(root: string, rel: string): string {
  validateRelPath(rel);
  const realRoot = realpathSync(root);
  const parts = rel.split('/');
  const parentRel = parts.slice(0, -1).join('/');
  const parent = parentRel ? resolveInScope(realRoot, parentRel) : realRoot;
  const name = basename(rel);
  if (name !== parts[parts.length - 1] || name === '.' || name === '..') {
    throw new ForbiddenPathError();
  }
  const target = join(parent, name);
  if (existsSync(target) || lstatOrNull(target) !== null) {
    // An existing symlink must point inside; resolveInScope throws if not.
    return resolveInScope(realRoot, rel);
  }
  return target;
}

function lstatOrNull(path: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function rotateBackups(target: string): void {
  removeIfPresent(`${target}.bak.3`);
  for (const index of [2, 1]) {
    const from = `${target}.bak.${index}`;
    if (existsSync(from)) renameSync(from, `${target}.bak.${index + 1}`);
  }
  if (existsSync(target)) renameSync(target, `${target}.bak.1`);
}

function removeIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // already gone
  }
}

/**
 * Write through a temp file in the same directory and rename it into place, so
 * a reader never sees half a file. `backups` keeps the last three versions.
 */
export function atomicWriteInScope(
  root: string,
  rel: string,
  data: string | Uint8Array,
  options: { mode?: number; backups?: boolean } = {},
): string {
  const target = resolveForWrite(root, rel);
  // A write replaces a file. A folder of the same name is not moved aside or
  // buried under a file; the person is told instead.
  const existing = lstatOrNull(target);
  if (existing?.isDirectory()) {
    throw Object.assign(new Error('A folder with that name is already there.'), {
      code: 'EISDIR',
    });
  }
  const temp = join(
    dirname(target),
    `.${basename(target)}.hearth-tmp-${randomBytes(6).toString('hex')}`,
  );
  try {
    writeFileSync(temp, data, { mode: options.mode ?? 0o644, flag: 'wx' });
    // On the disk before the rename, so a power cut never swaps a good file
    // for an empty one.
    const handle = openSync(temp, 'r');
    try {
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
    if (options.backups) rotateBackups(target);
    renameSync(temp, target);
    return target;
  } catch (error) {
    removeIfPresent(temp);
    throw error;
  }
}

export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function ensureDir(path: string, mode = 0o755): void {
  mkdirSync(path, { recursive: true, mode });
}
