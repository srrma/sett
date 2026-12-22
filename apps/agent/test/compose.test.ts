import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { composeArgs, createComposeRunner } from '../src/docker/compose.js';

let dir: string;
let recorder: string;

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'hearth-compose-')));
  recorder = join(dir, 'fake-docker.mjs');
  writeFileSync(
    recorder,
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(process.env.RECORD, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');
if (args.includes('config') && process.env.SLOW) { setTimeout(() => {}, 5000); }
else if (args.includes('config') && process.env.FAIL) { console.error('yaml: bad'); process.exit(1); }
else if (args.includes('pull')) { console.log('pulling one'); console.log('pulling two'); }
else { console.log('up ' + args.join(' ')); }
`,
  );
  chmodSync(recorder, 0o755);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('the compose runner', () => {
  it('builds the exact argument array with project, file, directory and env', () => {
    expect(
      composeArgs(
        {
          stackName: 'm3demo',
          stackDir: '/opt/hearth/stacks/m3demo',
          composeFile: '/opt/hearth/stacks/m3demo/compose.yaml',
          envFile: '/opt/hearth/stacks/m3demo/.env',
        },
        ['up', '-d'],
      ),
    ).toEqual([
      'compose',
      '-p',
      'm3demo',
      '-f',
      '/opt/hearth/stacks/m3demo/compose.yaml',
      '--project-directory',
      '/opt/hearth/stacks/m3demo',
      '--env-file',
      '/opt/hearth/stacks/m3demo/.env',
      'up',
      '-d',
    ]);
  });

  it('runs in the stack directory and streams output lines', async () => {
    const record = join(dir, 'record-1.log');
    process.env.RECORD = record;
    const seen: string[] = [];
    const runner = createComposeRunner({ binary: recorder });
    const result = await runner.run(
      {
        stackName: 'm3demo',
        stackDir: dir,
        composeFile: join(dir, 'compose.yaml'),
        onOutput: (line) => seen.push(line),
      },
      ['pull'],
    );
    expect(result.ok).toBe(true);
    expect(seen).toEqual(['pulling one', 'pulling two']);
    const calls = readFileSync(record, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(calls[0].cwd).toBe(dir);
    expect(calls[0].args.slice(0, 6)).toEqual([
      'compose',
      '-p',
      'm3demo',
      '-f',
      join(dir, 'compose.yaml'),
      '--project-directory',
    ]);
  });

  it('reports a failed validation with the daemon text', async () => {
    process.env.RECORD = join(dir, 'record-2.log');
    process.env.FAIL = '1';
    const runner = createComposeRunner({ binary: recorder });
    const result = await runner.validate({
      stackName: 'bad',
      stackDir: dir,
      composeFile: join(dir, 'compose.yaml'),
    });
    delete process.env.FAIL;
    expect(result.ok).toBe(false);
    expect(result.output).toContain('yaml: bad');
    expect(result.exitCode).toBe(1);
  });

  it('stops a validation that hangs', async () => {
    process.env.RECORD = join(dir, 'record-3.log');
    process.env.SLOW = '1';
    const runner = createComposeRunner({ binary: recorder });
    const result = await runner.run(
      { stackName: 'slow', stackDir: dir, composeFile: join(dir, 'compose.yaml') },
      ['config', '-q'],
      100,
    );
    delete process.env.SLOW;
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
  });
});
