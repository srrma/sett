import Docker from 'dockerode';
import { execa } from 'execa';

import { envOr } from './env.js';

/** Docker and Compose versions are reported by the daemon, not guessed from a file. */
export async function detectDockerVersions(): Promise<{
  dockerVersion: string;
  composeVersion: string;
}> {
  const [engine, compose] = await Promise.all([
    execa('docker', ['version', '--format', '{{.Server.Version}}'], {
      reject: false,
      timeout: 3000,
      stdin: 'ignore',
    }),
    execa('docker', ['compose', 'version', '--short'], {
      reject: false,
      timeout: 3000,
      stdin: 'ignore',
    }),
  ]);
  let dockerVersion =
    engine.exitCode === 0
      ? String(engine.stdout ?? '')
          .trim()
          .replace(/^v/, '')
      : '';
  const composeVersion =
    compose.exitCode === 0
      ? String(compose.stdout ?? '')
          .trim()
          .replace(/^v/, '')
      : '';
  if (!dockerVersion) {
    // The container image has no Docker CLI; the daemon still reports its version.
    try {
      const socketPath = envOr(process.env.HEARTH_DOCKER_SOCKET, '/var/run/docker.sock');
      const version = (await Promise.race([
        new Docker({ socketPath }).version(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 3000)),
      ])) as { Version?: string };
      dockerVersion = String(version.Version ?? '').replace(/^v/, '');
    } catch {
      dockerVersion = '';
    }
  }
  // shortcut: Compose version comes from the CLI only, so the container install leaves it blank, revisit if Compose metadata is exposed over the daemon API
  return { dockerVersion, composeVersion };
}
