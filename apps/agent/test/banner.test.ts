import { describe, expect, it } from 'vitest';

import { agentBanner } from '../src/banner.js';

describe('agent banner', () => {
  it('names the agent and the protocol it speaks', () => {
    expect(agentBanner()).toMatch(/^hearth-agent \d+\.\d+\.\d+ \(agent protocol \d+\)$/);
  });
});
