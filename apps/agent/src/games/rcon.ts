import { execa } from 'execa';
import { Rcon } from 'rcon-client';

/**
 * Sending one command to a running game, however that game listens. Socket
 * RCON reaches the container over the bridge network (never a published
 * port); exec RCON runs the client the image already ships; stdin writes to
 * the attached console. All three return what the game printed back, or null
 * when the mode has no reply.
 */
export type ConsoleMode = 'stdin' | 'rcon' | 'log';

export type GameConsole = {
  mode: ConsoleMode;
  /** Send a command and return the reply text when the mode has one. */
  send(command: string): Promise<string | null>;
};

export type RconTarget =
  | { transport: 'socket'; host: string; port: number; password: string }
  | { transport: 'exec'; containerId: string; args: string[] };

export const RCON_TIMEOUT_MS = 5000;

function rconFailure(): Error {
  return new Error('The game did not answer its console. It may still be starting.');
}

/** One connect, one command, close: RCON sessions are cheap and must not linger. */
export async function rconOnce(target: RconTarget, command: string): Promise<string> {
  if (target.transport === 'exec') {
    const result = await execa('docker', ['exec', target.containerId, ...target.args, command], {
      reject: false,
      timeout: RCON_TIMEOUT_MS + 2000,
    });
    if (result.exitCode !== 0) throw rconFailure();
    return result.stdout;
  }

  let rcon: Rcon | null = null;
  try {
    rcon = await Rcon.connect({
      host: target.host,
      port: target.port,
      password: target.password,
      timeout: RCON_TIMEOUT_MS,
      connectTimeout: RCON_TIMEOUT_MS,
      reconnect: false,
      heartbeat: 0,
    });
    return await rcon.send(command, { timeout: RCON_TIMEOUT_MS });
  } catch {
    throw rconFailure();
  } finally {
    await rcon?.end().catch(() => undefined);
  }
}

/**
 * Retries once after a failure, as the spec asks: the first attempt often
 * lands while the game is still binding its RCON port.
 */
export async function rconWithRetry(
  target: RconTarget,
  command: string,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<string> {
  try {
    return await rconOnce(target, command);
  } catch {
    await wait(1000);
    return rconOnce(target, command);
  }
}
