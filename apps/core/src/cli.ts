import { AGENT_PROTOCOL, VERSION } from '@hearth/shared';

import { backupDatabase, restoreDatabase, setConfig, unlockAccount } from './commands.js';

export type Command =
  | { kind: 'serve' }
  | { kind: 'version'; detail: boolean }
  | { kind: 'db-backup' }
  | { kind: 'db-restore'; source: string }
  | { kind: 'user-unlock'; email: string }
  | { kind: 'config-set'; key: string; value: string }
  | { kind: 'help' }
  | { kind: 'error'; message: string };

export function parseArgs(argv: string[]): Command {
  const [first, second, third] = argv;

  if (first === '--help' || first === '-h' || first === 'help') {
    return { kind: 'help' };
  }
  if (first === '--version' || first === '-v') {
    return { kind: 'version', detail: false };
  }
  if (first === 'version') {
    return { kind: 'version', detail: true };
  }
  if (first === undefined) {
    // No arguments is what the service unit runs: start the dashboard.
    return { kind: 'serve' };
  }

  if (first === 'db') {
    if (second === 'backup') {
      return { kind: 'db-backup' };
    }
    if (second === 'restore') {
      return third
        ? { kind: 'db-restore', source: third }
        : {
            kind: 'error',
            message:
              'Say which backup to restore, for example: hearth db restore /var/lib/hearth/backups/hearth-2026-01-01.db',
          };
    }
    return {
      kind: 'error',
      message:
        'The database command has two forms: "hearth db backup" and "hearth db restore <file>".',
    };
  }

  if (first === 'user') {
    if (second === 'unlock') {
      return third
        ? { kind: 'user-unlock', email: third }
        : {
            kind: 'error',
            message: 'Say which account to unlock, for example: hearth user unlock you@home.lan',
          };
    }
    return {
      kind: 'error',
      message: 'The user command has one form: "hearth user unlock <email>".',
    };
  }

  if (first === 'config') {
    if (second === 'set' && third !== undefined && argv[3] !== undefined) {
      return { kind: 'config-set', key: third, value: argv[3] };
    }
    return {
      kind: 'error',
      message:
        'The config command has one form: "hearth config set <key> <value>", for example "hearth config set listen :9000".',
    };
  }

  return {
    kind: 'error',
    message: `Hearth does not know the command "${first}". Run "hearth --help" to see the commands.`,
  };
}

const HELP = `Hearth

Usage:
  hearth                             start Hearth (this is what the service runs)
  hearth version                     show the core, web and agent protocol versions
  hearth db backup                   copy the database to /var/lib/hearth/backups
  hearth db restore <file>           replace the database with a backup
  hearth user unlock <email>         unlock a locked account
  hearth config set <key> <value>    change one setting in the service's env file

Options:
  -h, --help      show this message
  -v, --version   show the version`;

export function describe(command: Command): string {
  switch (command.kind) {
    case 'version':
      return command.detail
        ? [
            `core           ${VERSION}`,
            `web            ${VERSION}`,
            `agent protocol ${AGENT_PROTOCOL}`,
          ].join('\n')
        : VERSION;
    case 'help':
      return HELP;
    case 'error':
      return command.message;
    case 'serve':
      return 'Start Hearth.';
    case 'db-backup':
      return 'Back up the Hearth database.';
    case 'db-restore':
      return `Restore the Hearth database from ${command.source}.`;
    case 'user-unlock':
      return `Unlock the account ${command.email}.`;
    case 'config-set':
      return `Set ${command.key} to ${command.value}.`;
  }
}

export async function main(argv: string[]): Promise<number> {
  const command = parseArgs(argv);

  switch (command.kind) {
    case 'help':
      console.log(describe(command));
      return 0;
    case 'version':
      console.log(describe(command));
      return 0;
    case 'serve':
      return serve();
    case 'db-backup':
      return backupDatabase();
    case 'db-restore':
      return restoreDatabase(command.source);
    case 'user-unlock':
      return unlockAccount(command.email);
    case 'config-set':
      return setConfig(command.key, command.value);
    case 'error':
      console.error(command.message);
      return 2;
  }
}

/** Loaded on demand so `hearth --version` does not pull in the web stack. */
async function serve(): Promise<number> {
  const { startServer } = await import('./start.js');

  let started;
  try {
    started = await startServer();
  } catch (error) {
    console.error(startupFailure(error));
    // The plain sentence is for the person; this is the detail for the log.
    console.error(error);
    return 1;
  }

  console.log(`Hearth is running at ${started.url}. Open it in a browser.`);

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`\nStopping Hearth (${signal})...`);
    // Ten seconds, then exit whatever is still open: a stream nobody reads
    // must not keep the process alive until the service manager kills it.
    const limit = setTimeout(() => {
      console.error('Hearth did not finish stopping in time and is exiting anyway.');
      process.exit(0);
    }, 10_000);
    limit.unref?.();
    try {
      await started.close();
    } finally {
      process.exit(0);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  return 0;
}

/** A failure at startup said in words a non-technical person can act on. */
export function startupFailure(error: unknown): string {
  const code = (error as { code?: string } | null)?.code;
  switch (code) {
    case 'EADDRINUSE':
      return 'That port is already in use. Stop the other program, or set HEARTH_LISTEN to a different port.';
    case 'EACCES':
      return 'Hearth is not allowed to use that port. Pick a port above 1024, or give Hearth the right to bind it.';
    case 'EADDRNOTAVAIL':
      return 'That address does not belong to this machine. Check HEARTH_LISTEN.';
    case 'ENOSPC':
      return 'The disk is full, so Hearth could not save its data. Free some space and start it again.';
    default:
      return 'Hearth could not start. The reason is in the log just below this line.';
  }
}
