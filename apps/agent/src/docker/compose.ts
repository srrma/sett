import { execa } from 'execa';

export type ComposeSpec = {
  stackName: string;
  stackDir: string;
  composeFile: string;
  envFile?: string | null;
  timeoutMs?: number;
  onOutput?: (line: string) => void;
};

export type ComposeResult = {
  ok: boolean;
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  error?: string;
};

/**
 * The one place that runs the compose binary. It is always an argument array
 * with an explicit project name, file and directory, so the working directory
 * a user happened to be in can never decide what gets started.
 */
export function composeArgs(spec: ComposeSpec, verb: string[]): string[] {
  const args = [
    'compose',
    '-p',
    spec.stackName,
    '-f',
    spec.composeFile,
    '--project-directory',
    spec.stackDir,
  ];
  if (spec.envFile) args.push('--env-file', spec.envFile);
  return [...args, ...verb];
}

export function createComposeRunner(options: { binary?: string } = {}) {
  const binary = options.binary ?? 'docker';

  async function run(
    spec: ComposeSpec,
    verb: string[],
    timeoutMs = spec.timeoutMs ?? 60_000,
  ): Promise<ComposeResult> {
    const lines: string[] = [];
    let partial = '';
    const collect = (chunk: Buffer | string): void => {
      partial += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      for (;;) {
        const newline = partial.indexOf('\n');
        if (newline < 0) break;
        const line = partial.slice(0, newline).replace(/\r$/, '');
        partial = partial.slice(newline + 1);
        lines.push(line);
        spec.onOutput?.(line);
      }
    };

    try {
      const child = execa(binary, composeArgs(spec, verb), {
        cwd: spec.stackDir,
        reject: false,
        timeout: timeoutMs,
        buffer: false,
        stdin: 'ignore',
      });
      child.stdout?.on('data', collect);
      child.stderr?.on('data', collect);
      const result = await child;
      if (partial.length > 0) {
        lines.push(partial);
        spec.onOutput?.(partial);
      }
      if (result.exitCode === 0 && !result.timedOut) {
        return { ok: true, exitCode: 0, output: lines.join('\n'), timedOut: false };
      }
      return {
        ok: false,
        exitCode: typeof result.exitCode === 'number' ? result.exitCode : null,
        output: lines.join('\n'),
        timedOut: result.timedOut === true,
        error: result.timedOut
          ? 'The compose command took too long and was stopped.'
          : result.exitCode === undefined
            ? (result.shortMessage ?? result.message ?? 'The compose command could not be started.')
            : `The compose command exited with code ${result.exitCode}.`,
      };
    } catch (error) {
      return {
        ok: false,
        exitCode: null,
        output: lines.join('\n'),
        timedOut: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  return {
    run,
    validate(spec: ComposeSpec): Promise<ComposeResult> {
      return run({ ...spec, onOutput: undefined }, ['config', '-q'], 15_000);
    },
  };
}

export type ComposeRunner = ReturnType<typeof createComposeRunner>;
