import { createCollector } from '@hearth/agent/collect';
import { createDockerClient } from '@hearth/agent/docker';
import { listListeningPorts } from '@hearth/agent/net';

import { agentBanner } from './banner.js';
import { envOr, envValue } from './env.js';
import { createAgentLink } from './link.js';
import { createAgentRuntime } from './runtime.js';

export type AgentCommand =
  | {
      kind: 'run';
      hub: string;
      token: string;
      hubKey?: string;
      dataDir: string;
      acceptNewHub: boolean;
    }
  | { kind: 'version' }
  | { kind: 'help' }
  | { kind: 'error'; message: string };

export function parseAgentArgs(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): AgentCommand {
  // The service and the container image start the agent with no arguments
  // and everything in the environment; with neither, there is nothing to do.
  if (argv.length === 0 && !envValue(env.HEARTH_AGENT_HUB)) return { kind: 'help' };
  if (argv.includes('--version') || argv.includes('-v')) return { kind: 'version' };
  if (argv.includes('--help') || argv.includes('-h')) return { kind: 'help' };
  let hub = envValue(env.HEARTH_AGENT_HUB);
  let token = envValue(env.HEARTH_AGENT_TOKEN);
  let hubKey = envValue(env.HEARTH_AGENT_HUB_KEY);
  let dataDir = envOr(env.HEARTH_AGENT_DATA_DIR, '/var/lib/hearth-agent');
  let acceptNewHub = env.HEARTH_AGENT_ACCEPT_NEW_HUB === '1';

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--accept-new-hub') {
      acceptNewHub = true;
      continue;
    }
    const value = argv[index + 1];
    if (arg === '--hub' || arg === '--token' || arg === '--key' || arg === '--data-dir') {
      if (!value || value.startsWith('--')) {
        return { kind: 'error', message: `The ${arg} option needs a value.` };
      }
      index += 1;
      if (arg === '--hub') hub = value;
      if (arg === '--token') token = value;
      if (arg === '--key') hubKey = value;
      if (arg === '--data-dir') dataDir = value;
      continue;
    }
    return { kind: 'error', message: `The agent does not know the option "${arg}".` };
  }

  if (!hub)
    return {
      kind: 'error',
      message: 'Say where Hearth is with --hub, for example --hub http://192.168.1.20:8080.',
    };
  if (!token) return { kind: 'error', message: 'Say which pairing token to use with --token.' };
  return { kind: 'run', hub, token, hubKey, dataDir, acceptNewHub };
}

const HELP = `Hearth agent

Usage:
  hearth-agent --hub <url> --token <token> [--key <hub-key>] [--accept-new-hub]

Options:
  --hub <url>         address of Hearth, for example http://192.168.1.20:8080
  --token <token>     one-use pairing token from the Add machine dialog
  --key <key>         Hearth's public key shown in the install command
  --accept-new-hub    trust a new hub key after reinstalling Hearth
  --data-dir <dir>    where the agent keeps its key (default /var/lib/hearth-agent)
  -v, --version       show the agent version
  -h, --help          show this message`;

export async function main(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  const command = parseAgentArgs(argv, env);
  switch (command.kind) {
    case 'version':
      console.log(agentBanner());
      return 0;
    case 'help':
      console.log(HELP);
      return 0;
    case 'error':
      console.error(command.message);
      return 2;
    case 'run':
      return runAgent(command, env);
  }
}

function runAgent(
  command: Extract<AgentCommand, { kind: 'run' }>,
  env: Record<string, string | undefined>,
): Promise<number> {
  const socketPath = envValue(env.HEARTH_DOCKER_SOCKET);
  const link = createAgentLink({
    hub: command.hub,
    token: command.token,
    hubKey: command.hubKey,
    dataDir: command.dataDir,
    acceptNewHub: command.acceptNewHub,
    runtime: () =>
      createAgentRuntime({
        collector: createCollector(),
        docker: createDockerClient(socketPath ? { socketPath } : {}),
        listeningPorts: async () => listListeningPorts(),
        stacksDir: envOr(env.HEARTH_STACKS_DIR, '/opt/hearth/stacks'),
        dataDir: command.dataDir,
        // The remote agent has no database; core sends the stack name with each scope.
        stackForGame: () => null,
      }),
    log: (line) => console.log(`hearth-agent: ${line}`),
  });
  console.log(agentBanner());
  link.start();
  return new Promise<number>((resolve) => {
    const stop = (): void => {
      link.stop();
      resolve(0);
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}
