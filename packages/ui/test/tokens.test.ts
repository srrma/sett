import { describe, expect, it } from 'vitest';

import { tokens } from '../src/index.js';

describe('design tokens', () => {
  it('keeps the phone breakpoint in range', () => {
    expect(tokens.breakpoints.phone).toBe(360);
    expect(tokens.space.md).toBeLessThan(tokens.space.lg);
  });
});
