import { describe, expect, it } from 'vitest';

import { TEMPLATE_SCHEMA_VERSION } from '../src/index.js';

describe('template catalogue', () => {
  it('stamps the template format version', () => {
    expect(TEMPLATE_SCHEMA_VERSION).toBe(1);
  });
});
