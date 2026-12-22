import { describe, expect, it } from 'vitest';

import { parseAgentArgs } from '../src/cli.js';
import { envOr, envValue } from '../src/env.js';
import { procRoot, sysRoot } from '../src/collect/paths.js';

describe('the agent command line', () => {
  it('starts from the environment alone, as the service and the image do', () => {
    const command = parseAgentArgs([], {
      HEARTH_AGENT_HUB: 'http://192.168.1.20:8080',
      HEARTH_AGENT_TOKEN: 'pairing-token',
      HEARTH_AGENT_HUB_KEY: 'ssh-ed25519AAAA',
      HEARTH_AGENT_DATA_DIR: '/var/lib/hearth-agent',
    });
    expect(command).toEqual({
      kind: 'run',
      hub: 'http://192.168.1.20:8080',
      token: 'pairing-token',
      hubKey: 'ssh-ed25519AAAA',
      dataDir: '/var/lib/hearth-agent',
      acceptNewHub: false,
    });
  });

  it('shows help only when there is neither an argument nor a hub', () => {
    expect(parseAgentArgs([], {})).toEqual({ kind: 'help' });
    expect(parseAgentArgs([], { HEARTH_AGENT_HUB: '   ' })).toEqual({ kind: 'help' });
    expect(parseAgentArgs(['--help'], { HEARTH_AGENT_HUB: 'http://x' })).toEqual({ kind: 'help' });
    // A hub without a token is a mistake worth a sentence, not the help text.
    expect(parseAgentArgs([], { HEARTH_AGENT_HUB: 'http://x' })).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('--token'),
    });
  });

  it('treats a variable set to nothing as not set', () => {
    const command = parseAgentArgs([], {
      HEARTH_AGENT_HUB: 'http://x',
      HEARTH_AGENT_TOKEN: 't',
      HEARTH_AGENT_DATA_DIR: '',
      HEARTH_AGENT_HUB_KEY: '',
    });
    expect(command).toMatchObject({
      kind: 'run',
      dataDir: '/var/lib/hearth-agent',
      hubKey: undefined,
    });
    expect(envOr('', '/proc')).toBe('/proc');
    expect(envOr('  ', '/proc')).toBe('/proc');
    expect(envOr('/host/proc', '/proc')).toBe('/host/proc');
    expect(envValue(undefined)).toBeUndefined();
  });

  it('reads procfs and sysfs from their real places when the override is blank', () => {
    // The shipped env file lists both variables with empty values.
    const previousProc = process.env.HEARTH_HOST_PROC;
    const previousSys = process.env.HEARTH_HOST_SYS;
    try {
      process.env.HEARTH_HOST_PROC = '';
      process.env.HEARTH_HOST_SYS = '';
      expect(procRoot()).toBe('/proc');
      expect(sysRoot()).toBe('/sys');
      process.env.HEARTH_HOST_PROC = '/host/proc';
      expect(procRoot()).toBe('/host/proc');
    } finally {
      if (previousProc === undefined) delete process.env.HEARTH_HOST_PROC;
      else process.env.HEARTH_HOST_PROC = previousProc;
      if (previousSys === undefined) delete process.env.HEARTH_HOST_SYS;
      else process.env.HEARTH_HOST_SYS = previousSys;
    }
  });
});
