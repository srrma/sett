// Starts a throwaway Hearth for the Playwright suite: its own database and
// stacks folder under a temp dir, on a port the dev server does not use.
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'hearth-e2e-'));
mkdirSync(join(dir, 'data'), { recursive: true });
mkdirSync(join(dir, 'stacks'), { recursive: true });

const child = spawn(process.execPath, ['apps/core/dist/index.js'], {
  env: {
    ...process.env,
    HEARTH_DATA_DIR: join(dir, 'data'),
    HEARTH_STACKS_DIR: join(dir, 'stacks'),
    HEARTH_LISTEN: '127.0.0.1:18110',
    HEARTH_DOCKER_SOCKET: process.env.HEARTH_DOCKER_SOCKET || '/var/run/docker.sock',
  },
  stdio: ['ignore', 'ignore', 'inherit'],
});

const stop = () => child.kill('SIGTERM');
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
child.on('exit', (code) => process.exit(code ?? 0));
