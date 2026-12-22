import type { Collector } from '@hearth/agent/collect';
import type { DockerClient } from '@hearth/agent/docker';
import { describe, expect, it } from 'vitest';

import { createInprocClient } from '../src/transport/inproc.js';
import { makeSample } from './helpers.js';

const noDocker: DockerClient = {
  async ping() {
    return { ok: true };
  },
  async list() {
    return [];
  },
  async inspect() {
    throw new Error('unused');
  },
  async start() {},
  async stop() {},
  async restart() {},
  async pause() {},
  async unpause() {},
  async remove() {},
  async logs() {
    return [];
  },
  async followLogs() {
    return { stop() {} };
  },
  async openTerminal() {
    throw new Error('unused');
  },
  async tagImage() {},
  async imageDigest() {
    return null;
  },
  async statsOnce() {
    return {
      ts: 0,
      cpuPct: 0,
      memUsed: 0,
      memLimit: null,
      netRxBps: 0,
      netTxBps: 0,
      blkReadBps: 0,
      blkWriteBps: 0,
      rxTotal: 0,
      txTotal: 0,
      readTotal: 0,
      writeTotal: 0,
    };
  },
};

describe('in-process agent client', () => {
  it('runs one collection at a time', async () => {
    let active = 0;
    let most = 0;

    const collector: Collector = {
      async metadata() {
        return {
          os: 'test',
          kernel: 'test',
          arch: 'x64',
          cpuModel: 'test',
          cores: 1,
          memTotal: 1,
          dockerVersion: '',
          composeVersion: '',
          hostname: 'test',
        };
      },
      async collect() {
        active += 1;
        most = Math.max(most, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return makeSample(1_700_000_000_000);
      },
    };

    const client = createInprocClient(collector, noDocker);
    await Promise.all([client.statsOnce(), client.statsOnce(), client.statsOnce()]);

    // The collector keeps the previous reading between calls; overlapping calls
    // would corrupt the deltas.
    expect(most).toBe(1);
  });

  it('keeps going after a failed collection', async () => {
    let calls = 0;
    const collector: Collector = {
      async metadata() {
        throw new Error('unused');
      },
      async collect() {
        calls += 1;
        if (calls === 1) throw new Error('read failed');
        return makeSample(1_700_000_000_000);
      },
    };

    const client = createInprocClient(collector, noDocker);
    await expect(client.statsOnce()).rejects.toThrow('read failed');
    await expect(client.statsOnce()).resolves.toMatchObject({ ts: 1_700_000_000_000 });
  });
});
