import { describe, expect, it } from 'vitest';

import type { Collector } from '../src/collect/index.js';
import type { DockerClient } from '../src/docker/client.js';
import { createChannelMux } from '../src/rpc.js';
import { createAgentRuntime } from '../src/runtime.js';

function runtimeWithFollower(stop: () => void) {
  const mux = createChannelMux({ sendBinary: () => undefined, sendText: () => undefined });
  const runtime = createAgentRuntime({
    collector: {} as unknown as Collector,
    docker: {
      async followLogs() {
        return { stop };
      },
    } as unknown as DockerClient,
    listeningPorts: async () => [],
    stacksDir: '/tmp/hearth-stacks',
    dataDir: '/tmp/hearth-data',
    stackForGame: () => null,
  });
  const controller = new AbortController();
  const open = () =>
    runtime.handlers['apps.logs']!(
      { id: 'c1', tail: 10, follow: true },
      { requestId: 1, signal: controller.signal, channels: mux, notify: () => undefined },
    );
  return { mux, runtime, open };
}

describe('agent runtime stream cleanup', () => {
  it('stops a followed log stream when the hub closes its channel', async () => {
    let stopped = false;
    const { mux, runtime, open } = runtimeWithFollower(() => {
      stopped = true;
    });
    const result = (await open()) as { channel: number };
    await new Promise((resolve) => setImmediate(resolve));
    mux.handleControl({ t: 'close', channel: result.channel });
    expect(stopped).toBe(true);
    runtime.dispose();
  });

  it('stops followed log streams when the socket closes', async () => {
    let stopped = false;
    const { runtime, open } = runtimeWithFollower(() => {
      stopped = true;
    });
    await open();
    await new Promise((resolve) => setImmediate(resolve));
    runtime.dispose();
    expect(stopped).toBe(true);
  });
});
