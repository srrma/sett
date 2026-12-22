import { randomBytes } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  createReadStream,
  createWriteStream,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { execa } from 'execa';

import type { FileContent, FileEntry } from '@hearth/shared';

import {
  atomicWriteInScope,
  ForbiddenPathError,
  resolveForWrite,
  resolveInScope,
  validateRelPath,
} from './fs/guard.js';

/**
 * Every file operation for a game's data folder, expressed relative to one
 * root that was resolved from the database. Paths are validated by the guard
 * before anything touches the disk.
 */
export type FileScope = {
  root: string;
};

export const MAX_READ_BYTES = 2 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 1024 * 1024 * 1024;

/**
 * A file problem in a sentence the person can act on. `rpcCode` is the
 * JSON-RPC code it travels as; the system's own words never leave the machine.
 */
export class FileOperationError extends Error {
  readonly rpcCode: number;
  constructor(rpcCode: number, message: string) {
    super(message);
    this.name = 'FileOperationError';
    this.rpcCode = rpcCode;
  }
}

const BINARY_EXTENSIONS = new Set([
  'wld',
  'db',
  'mca',
  'mcr',
  'zip',
  'gz',
  'zst',
  'tar',
  'jar',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'ico',
  'pdf',
  'class',
  'dat',
  'bin',
]);

export function looksBinary(name: string, sample: Buffer): boolean {
  const extension = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
  if (BINARY_EXTENSIONS.has(extension)) return true;
  const window = sample.subarray(0, 8000);
  let suspicious = 0;
  for (const byte of window) {
    if (byte === 0) return true;
    if (byte < 7 || (byte > 13 && byte < 32)) suspicious += 1;
  }
  return window.length > 0 && suspicious / window.length > 0.1;
}

export function listDir(scope: FileScope, rel: string): FileEntry[] {
  const dir = resolveInScope(scope.root, rel === '' || rel === '.' ? '' : rel);
  // .hearth-tmp is Hearth's own upload staging: not user content, not shown.
  const entries = readdirSync(dir, { withFileTypes: true }).filter(
    (entry) => entry.name !== '.hearth-tmp',
  );
  return entries
    .map((entry) => {
      const full = join(dir, entry.name);
      let size = 0;
      let mtime = 0;
      let type: FileEntry['type'] = 'other';
      try {
        const stat = lstatSync(full);
        size = stat.size;
        // A clock that went backwards can give a negative time; the page shows 0 then.
        mtime = Math.max(0, Math.floor(stat.mtimeMs));
        type = stat.isSymbolicLink()
          ? 'symlink'
          : stat.isDirectory()
            ? 'dir'
            : stat.isFile()
              ? 'file'
              : 'other';
      } catch {
        // A dangling entry is still listed; it just has no size.
      }
      return { name: entry.name, type, size, mtime };
    })
    .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
}

export function readFile(scope: FileScope, rel: string, maxBytes = MAX_READ_BYTES): FileContent {
  const target = resolveInScope(scope.root, rel);
  const stat = statSync(target);
  if (!stat.isFile()) throw new FileOperationError(-32000, 'That is not a file.');
  const truncated = stat.size > maxBytes;
  // Read no more than the limit: the data folder can hold a world of many
  // gigabytes, and loading one whole would take the hub down with it.
  const wanted = Math.min(stat.size, maxBytes);
  const data = readPrefix(target, wanted);
  const binary = looksBinary(basename(target), data);
  return {
    path: rel,
    content: binary ? data.toString('base64') : data.toString('utf8'),
    encoding: binary ? 'base64' : 'utf8',
    truncated,
    binary,
    size: stat.size,
  };
}

function readPrefix(path: string, length: number): Buffer {
  const data = Buffer.allocUnsafe(length);
  const handle = openSync(path, 'r');
  try {
    let read = 0;
    while (read < length) {
      const chunk = readSync(handle, data, read, length - read, read);
      if (chunk === 0) break;
      read += chunk;
    }
    return read === length ? data : data.subarray(0, read);
  } finally {
    closeSync(handle);
  }
}

export function writeFile(
  scope: FileScope,
  rel: string,
  content: string,
  options: { createBackup?: boolean } = {},
): { ok: true; backupPath?: string } {
  const target = resolveForWrite(scope.root, rel);
  atomicWriteInScope(scope.root, rel, content, { backups: options.createBackup === true });
  // A backup exists only if there was a file to keep. It is named relative to
  // the data folder, like every path the page sends.
  const backupRel = `${rel}.bak.1`;
  const kept = options.createBackup === true && statOrNull(`${target}.bak.1`)?.isFile();
  return { ok: true, backupPath: kept ? backupRel : undefined };
}

function statOrNull(path: string): ReturnType<typeof statSync> | null {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

export function mkdir(scope: FileScope, rel: string): void {
  mkdirSync(resolveForWrite(scope.root, rel), { recursive: false });
}

export function rename(scope: FileScope, from: string, to: string): void {
  const source = resolveInScope(scope.root, from);
  const target = resolveForWrite(scope.root, to);
  // Renaming over an existing name would replace it without a trace.
  if (source !== target && lstatOrNull(target) !== null) {
    throw new FileOperationError(-32003, 'Something is already there with that name.');
  }
  renameSync(source, target);
}

function lstatOrNull(path: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/** Files and empty directories only: the UI never deletes a tree. */
export function remove(scope: FileScope, rel: string): void {
  const target = resolveInScope(scope.root, rel);
  if (target === scope.root) {
    throw new FileOperationError(-32000, 'The data folder itself cannot be deleted.');
  }
  if (lstatSync(target).isDirectory()) {
    rmdirSync(target);
    return;
  }
  unlinkSync(target);
}

export async function upload(
  scope: FileScope,
  rel: string,
  source: NodeJS.ReadableStream,
  maxBytes = MAX_UPLOAD_BYTES,
): Promise<{ bytes: number }> {
  const target = resolveForWrite(scope.root, rel);
  const temp = join(
    stagingDir(scope),
    `${basename(target)}.${randomBytes(8).toString('hex')}.part`,
  );
  let bytes = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      if (bytes > maxBytes) done(new Error('The file is larger than allowed.'));
      else done(null, chunk);
    },
  });
  try {
    // "wx": a temp name that exists already is never written through.
    await pipeline(source, counter, createWriteStream(temp, { mode: 0o644, flags: 'wx' }));
    renameSync(temp, target);
    return { bytes };
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // already gone
    }
    throw error;
  }
}

/**
 * `<root>/.hearth-tmp`, made sure to be a real folder inside the scope. The
 * data folder is writable by the game, so a link of that name could otherwise
 * send every upload somewhere else on the disk.
 */
function stagingDir(scope: FileScope): string {
  const realRoot = realpathSync(scope.root);
  const dir = join(realRoot, '.hearth-tmp');
  const existing = lstatOrNull(dir);
  if (existing && !existing.isDirectory()) {
    throw new ForbiddenPathError('.hearth-tmp is not a folder, so a file cannot be staged there.');
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (realpathSync(dir) !== dir) throw new ForbiddenPathError();
  return dir;
}

export function download(
  scope: FileScope,
  rel: string,
): { stream: NodeJS.ReadableStream; size: number } {
  const target = resolveInScope(scope.root, rel);
  const stat = statSync(target);
  if (!stat.isFile()) throw new FileOperationError(-32000, 'That is not a file.');
  return { stream: createReadStream(target), size: stat.size };
}

export async function zipDirectory(scope: FileScope, rel: string, to: string): Promise<void> {
  const source = resolveInScope(scope.root, rel);
  const target = resolveForWrite(scope.root, to);
  const result = await execa('tar', ['-czf', target, '-C', source, '.'], { reject: false });
  if (result.exitCode !== 0) {
    try {
      unlinkSync(target);
    } catch {
      // nothing to clean
    }
    throw new Error(result.stderr || 'The archive could not be created.');
  }
}

/**
 * One entry name from `tar -tzf`, reduced to the path it would write, or
 * `null` for the archive's own `.` entry. A name that is absolute or climbs
 * out is refused: tar would happily write it outside the target folder.
 */
export function cleanArchiveName(name: string): string | null {
  const cleaned = name.replace(/\/+$/, '').replace(/^(\.\/)+/, '');
  if (cleaned === '' || cleaned === '.') return null;
  validateRelPath(cleaned);
  return cleaned;
}

/**
 * `tar -tvzf` lines start with the entry type. Only plain files and folders
 * may be unpacked: a link entry is followed by tar on the next entry, which is
 * how an archive writes outside the folder it is unpacked into.
 */
export function archiveTypeProblem(lines: string[]): string | null {
  for (const line of lines) {
    if (!line.trim()) continue;
    const kind = line[0];
    if (kind !== '-' && kind !== 'd') {
      return 'The archive contains a link or a special file, so nothing was unpacked.';
    }
  }
  return null;
}

/**
 * Copy a staging tree into a folder without ever writing through a symlink
 * that is already there: a link at the destination is removed, never followed.
 */
function mergeInto(source: string, destination: string): void {
  for (const name of readdirSync(source)) {
    const from = join(source, name);
    const to = join(destination, name);
    const fromStat = lstatSync(from);
    let toStat: ReturnType<typeof lstatSync> | null;
    try {
      toStat = lstatSync(to);
    } catch {
      toStat = null;
    }
    if (toStat?.isSymbolicLink()) {
      unlinkSync(to);
      toStat = null;
    }
    if (fromStat.isDirectory()) {
      if (toStat?.isDirectory()) {
        mergeInto(from, to);
        rmdirSync(from);
        continue;
      }
      if (toStat) unlinkSync(to);
      renameSync(from, to);
      continue;
    }
    if (toStat?.isDirectory()) {
      throw new FileOperationError(
        -32000,
        `"${name}" is a folder, so the archive was not unpacked over it.`,
      );
    }
    renameSync(from, to);
  }
}

/**
 * Unpack inside the scope, then move the result in. tar itself writes through
 * a link that the archive or the destination contains, so it only ever runs
 * in an empty private folder and the move never follows a link.
 */
export async function unzipArchive(scope: FileScope, rel: string, to: string): Promise<void> {
  const source = resolveInScope(scope.root, rel);
  const target = resolveInScope(scope.root, to);
  if (!statSync(target).isDirectory()) {
    throw new FileOperationError(-32000, 'Unpack into a folder, not into a file.');
  }
  const work = mkdtempSync(join(stagingDir(scope), 'unzip-'));
  try {
    // The checked copy is the unpacked one: the game can rewrite the original.
    const copy = join(work, 'archive');
    copyFileSync(source, copy);

    const names = await execa('tar', ['-tzf', copy], { reject: false });
    if (names.exitCode !== 0) {
      throw new FileOperationError(-32000, 'The archive could not be read.');
    }
    const entries = names.stdout
      .split('\n')
      .map((name) => {
        try {
          return cleanArchiveName(name);
        } catch {
          throw new FileOperationError(
            -32000,
            'The archive contains a path that would land outside the folder, so nothing was unpacked.',
          );
        }
      })
      .filter((name): name is string => name !== null);
    if (entries.length > 20_000) {
      throw new FileOperationError(-32000, 'The archive has too many files to unpack here.');
    }

    const listing = await execa('tar', ['-tvzf', copy], { reject: false });
    if (listing.exitCode !== 0) {
      throw new FileOperationError(-32000, 'The archive could not be read.');
    }
    const typeProblem = archiveTypeProblem(listing.stdout.split('\n'));
    if (typeProblem) throw new FileOperationError(-32000, typeProblem);

    const unpacked = join(work, 'unpacked');
    mkdirSync(unpacked, { mode: 0o700 });
    const extracted = await execa(
      'tar',
      ['-xzf', copy, '-C', unpacked, '--no-same-owner', '--no-same-permissions'],
      { reject: false },
    );
    if (extracted.exitCode !== 0) {
      throw new FileOperationError(-32000, 'The archive could not be unpacked.');
    }
    mergeInto(unpacked, target);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
