import { describe, expect, it } from 'vitest';

import { createLoginLimiter } from '../src/security/rate-limit.js';

describe('sign-in rate limiting', () => {
  it('login_is_rate_limited_after_five_attempts', () => {
    let clock = 1_000_000;
    const limiter = createLoginLimiter({ now: () => clock });
    const key = 'login:192.0.2.10';

    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(limiter.check(key).allowed).toBe(true);
      limiter.recordFailure(key);
    }

    const blocked = limiter.check(key);
    expect(blocked.allowed).toBe(false);
    expect(blocked.allowed === false && blocked.retryAfterSeconds).toBeGreaterThan(0);

    // The block lifts after a minute, and a fresh address is never affected.
    clock += 61_000;
    expect(limiter.check(key).allowed).toBe(true);
    expect(limiter.check('login:192.0.2.11').allowed).toBe(true);
  });

  it('doubles the block on repeat offenders, up to the cap', () => {
    let clock = 0;
    const limiter = createLoginLimiter({
      now: () => clock,
      baseBlockMs: 60_000,
      maxBlockMs: 240_000,
    });
    const key = 'login:198.51.100.7';

    const blockUntil = (): number => {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        limiter.recordFailure(key);
      }
      const decision = limiter.check(key);
      return decision.allowed ? 0 : decision.retryAfterSeconds;
    };

    expect(blockUntil()).toBe(60);
    clock += 61_000;
    expect(blockUntil()).toBe(120);
    clock += 121_000;
    expect(blockUntil()).toBe(240);
    clock += 241_000;
    expect(blockUntil()).toBe(240);
  });

  it('forgets failures after a successful sign-in', () => {
    const clock = 0;
    const limiter = createLoginLimiter({ now: () => clock });
    const key = 'login:203.0.113.5';

    for (let attempt = 0; attempt < 4; attempt += 1) limiter.recordFailure(key);
    limiter.reset(key);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      limiter.recordFailure(key);
    }

    expect(limiter.check(key).allowed).toBe(true);
    expect(clock).toBe(0);
  });
});
