import { describe, expect, it } from 'vitest';

import { apiErrorSchema } from '../src/errors.js';
import { expectRoundTrip } from './support.js';

describe('API error shape', () => {
  it('round-trips a full error', () => {
    expectRoundTrip(apiErrorSchema, {
      error: {
        code: 'APP_NOT_RUNNING',
        message: 'That app is not running, so it has no console.',
        detail: 'container 3f2a state=exited exit=1',
        requestId: '01J0000000000000000000000',
      },
    });
  });

  it('round-trips an error with only a code and a message', () => {
    expectRoundTrip(apiErrorSchema, {
      error: { code: 'NOT_FOUND', message: 'There is nothing with that name.' },
    });
  });

  it('requires a message a person can read', () => {
    expect(() => apiErrorSchema.parse({ error: { code: 'X', message: '' } })).toThrow();
  });
});
