import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  statfsSync,
  unlinkSync,
  createReadStream,
  createWriteStream,
} from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createZstdCompress, createZstdDecompress } from 'node:zlib';

/**
 * A backup is the whole data folder as one archive, written outside the stack
 * so a compose edit or a stack delete can never take the only copy with it.
 * tar always gets an argument array; nothing here goes through a shell.
 */
export type BackupResult = { path: string; bytes: number };

/** A refusal the HTTP layer turns into "not enough disk space", not a 500. */
export class InsufficientDiskError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InsufficientDiskError';
  }
}

function dirSize(path: string): number {
  let total = 0;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const full = join(path, entry.name);
    if (entry.isDirectory()) total += dirSize(full);
    else if (entry.isFile()) total += statSync(full).size;
  }
  return total;
}

function formatMb(bytes: number): number {
  return Math.ceil(bytes / (1024 * 1024));
}

/**
 * The archive is roughly the data plus compressed overhead; leave a margin so
 * a backup that would fill the disk is refused before it writes anything.
 */
export function backupSpaceCheck(
  sourceBytes: number,
  freeBytes: number,
): { needed: number; ok: boolean } {
  const needed = Math.ceil(sourceBytes * 1.1) + 64 * 1024 * 1024;
  return { needed, ok: freeBytes >= needed };
}

export function assertRoomForBackup(backupDirectory: string, sourceDir: string): void {
  mkdirSync(backupDirectory, { recursive: true, mode: 0o700 });
  const stats = statfsSync(backupDirectory);
  const free = stats.bavail * stats.bsize;
  const { needed, ok } = backupSpaceCheck(dirSize(sourceDir), free);
  if (!ok) {
    throw new InsufficientDiskError(
      `There is not enough free disk space for a backup: it needs about ${formatMb(needed)} MB ` +
        `and this machine has ${formatMb(free)} MB free.`,
    );
  }
}

export function backupDir(dataDir: string, gameId: string): string {
  // The id becomes a path, so it gets the shape of an id before it is used as one.
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(gameId)) throw new Error('That is not a game id.');
  return join(dataDir, 'backups', gameId);
}

/**
 * `tar` reads the folder and Node compresses the stream, so no separate
 * `zstd` program has to be installed beside Hearth (tar --zstd needs one).
 */
async function archiveDirectory(sourceDir: string, target: string): Promise<void> {
  const tar = spawn('tar', ['-cf', '-', '-C', sourceDir, '.'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  tar.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const exited = new Promise<void>((resolve, reject) => {
    tar.on('error', reject);
    tar.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `tar stopped with code ${code ?? 'unknown'}`));
    });
  });
  try {
    await pipeline(tar.stdout, createZstdCompress(), createWriteStream(target, { mode: 0o600 }));
    await exited;
  } catch (error) {
    tar.kill();
    throw error;
  }
}

async function unpackArchive(archivePath: string, targetDir: string): Promise<void> {
  mkdirSync(targetDir, { recursive: true, mode: 0o755 });
  const tar = spawn('tar', ['-xf', '-', '-C', targetDir], {
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  let stderr = '';
  tar.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const exited = new Promise<void>((resolve, reject) => {
    tar.on('error', reject);
    tar.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || 'The backup could not be restored.'));
    });
  });
  try {
    await pipeline(createReadStream(archivePath), createZstdDecompress(), tar.stdin);
    await exited;
  } catch (error) {
    tar.kill();
    // tar's own sentence is better than a broken-pipe error.
    const tarFailure = await exited.then(
      () => null,
      (caught: unknown) => caught,
    );
    throw tarFailure ?? error;
  }
}

export async function createBackup(input: {
  dataDir: string;
  gameId: string;
  sourceDir: string;
  now?: () => number;
}): Promise<BackupResult> {
  const dir = backupDir(input.dataDir, input.gameId);
  assertRoomForBackup(dir, input.sourceDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = (input.now ?? Date.now)().toString();
  const target = join(dir, `${stamp}.tar.zst`);
  try {
    await archiveDirectory(input.sourceDir, target);
  } catch (error) {
    try {
      unlinkSync(target);
    } catch {
      // nothing was written
    }
    throw new Error(
      error instanceof Error && error.message
        ? `The backup could not be written: ${error.message}`
        : 'The backup could not be written.',
      { cause: error },
    );
  }
  return { path: target, bytes: statSync(target).size };
}

/** Oldest first, so callers can prune from the front. */
export function listBackupFiles(
  dataDir: string,
  gameId: string,
): { path: string; bytes: number }[] {
  const dir = backupDir(dataDir, gameId);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.tar.zst'))
    .sort()
    .map((name) => {
      const path = join(dir, name);
      return { path, bytes: statSync(path).size };
    });
}

export function pruneBackups(dataDir: string, gameId: string, keep: number): string[] {
  const files = listBackupFiles(dataDir, gameId);
  const removed: string[] = [];
  while (files.length > Math.max(1, keep)) {
    const oldest = files.shift();
    if (!oldest) break;
    unlinkSync(oldest.path);
    removed.push(oldest.path);
  }
  return removed;
}

/**
 * Extract an archive into a fresh directory next to the data folder. The old
 * folder is moved aside by the caller, never removed, so a failed restore
 * leaves both worlds on disk.
 */
export async function extractBackup(input: {
  archivePath: string;
  targetDir: string;
}): Promise<void> {
  await unpackArchive(input.archivePath, input.targetDir);
}

/**
 * Unpack beside the data folder, move the old folder aside, then put the new
 * one in place. The old folder is kept under its `pre-restore` name even when
 * the swap fails: a restore never removes the only copy of a world.
 */
export async function restoreBackup(input: {
  archivePath: string;
  targetDir: string;
  now?: () => number;
  /** Tests pass a fake unpacker; production always uses tar. */
  extract?: (input: { archivePath: string; targetDir: string }) => Promise<void>;
}): Promise<{ previousDataPath: string | null }> {
  const stamp = (input.now ?? Date.now)();
  const staging = `${input.targetDir}.restore-${stamp}`;
  try {
    await (input.extract ?? extractBackup)({
      archivePath: input.archivePath,
      targetDir: staging,
    });
  } catch (error) {
    // The staging folder is Hearth's own temporary copy, not user data.
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  const previous = `${input.targetDir}.pre-restore-${stamp}`;
  let moved = false;
  try {
    if (existsSync(input.targetDir)) {
      renameSync(input.targetDir, previous);
      moved = true;
    }
    renameSync(staging, input.targetDir);
    return { previousDataPath: moved ? previous : null };
  } catch {
    if (moved && !existsSync(input.targetDir)) {
      try {
        renameSync(previous, input.targetDir);
      } catch {
        // Both folders are still on disk; the message names them.
      }
    }
    throw new Error(
      `The backup was unpacked, but the folders could not be swapped. ` +
        `The old data is at ${previous} and the new data at ${staging}.`,
    );
  }
}

/** Remove one archive, and only one that lives in this game's backup folder. */
export function deleteBackupFile(dataDir: string, gameId: string, backupPath: string): void {
  const dir = backupDir(dataDir, gameId);
  const name = backupPath.split('/').pop() ?? '';
  if (!/^[A-Za-z0-9._-]+\.tar\.zst$/.test(name)) throw new Error('That is not a backup file.');
  unlinkSync(join(dir, name));
}
