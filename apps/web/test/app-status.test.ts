import type { AppSummary } from '@hearth/shared';
import { describe, expect, it } from 'vitest';

import { appStatus } from '../src/components/app-status.js';

function app(overrides: Partial<AppSummary>): AppSummary {
  return {
    id: 'a',
    hostId: 'local',
    name: 'app',
    displayName: null,
    image: 'nginx',
    imageDigest: null,
    state: 'running',
    health: 'none',
    exitCode: null,
    ports: [],
    stackId: null,
    stackName: null,
    stackManaged: null,
    composeService: null,
    limits: { nanoCpus: null, memory: null, memorySwap: null, pidsLimit: null },
    createdAt: 0,
    startedAt: null,
    updatedAt: 0,
    ...overrides,
  };
}

describe('app status', () => {
  it('treats a failed health check as needing attention, not running', () => {
    expect(appStatus(app({ health: 'unhealthy' }))).toMatchObject({ state: 'degraded' });
    expect(appStatus(app({ health: 'starting' }))).toMatchObject({ state: 'starting' });
    expect(appStatus(app({}))).toMatchObject({ state: 'running' });
  });

  it('separates a clean exit from a crash', () => {
    expect(appStatus(app({ state: 'exited', exitCode: 0 }))).toMatchObject({ state: 'stopped' });
    expect(appStatus(app({ state: 'exited', exitCode: 3 }))).toEqual({
      state: 'crashed',
      label: 'Crashed (exit 3)',
    });
  });

  it('shows a restart loop as restarting and a freeze as paused', () => {
    expect(appStatus(app({ state: 'restarting' }))).toMatchObject({ state: 'restarting' });
    expect(appStatus(app({ state: 'paused' }))).toMatchObject({ state: 'paused' });
  });
});
