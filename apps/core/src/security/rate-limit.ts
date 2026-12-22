export type LimitDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export type RateLimiter = {
  check(key: string): LimitDecision;
  recordFailure(key: string): void;
  reset(key: string): void;
};

type Entry = {
  failures: number;
  windowStart: number;
  blockedUntil: number;
  blocks: number;
};

export type LimiterOptions = {
  limit?: number;
  windowMs?: number;
  baseBlockMs?: number;
  maxBlockMs?: number;
  now?: () => number;
};

/**
 * Sign-in attempts per address: a burst limit inside a window, then a block
 * that doubles on each repeat. In memory on purpose — a restart clearing a
 * homelab owner's lockout is a feature, not a hole.
 */
export function createLoginLimiter(options: LimiterOptions = {}): RateLimiter {
  const limit = options.limit ?? 5;
  const windowMs = options.windowMs ?? 60_000;
  const baseBlockMs = options.baseBlockMs ?? 60_000;
  const maxBlockMs = options.maxBlockMs ?? 15 * 60_000;
  const now = options.now ?? Date.now;
  const entries = new Map<string, Entry>();

  return {
    check(key) {
      const entry = entries.get(key);
      if (!entry) return { allowed: true };
      const current = now();
      if (entry.blockedUntil > current) {
        return {
          allowed: false,
          retryAfterSeconds: Math.ceil((entry.blockedUntil - current) / 1000),
        };
      }
      return { allowed: true };
    },

    recordFailure(key) {
      const current = now();
      const entry = entries.get(key) ?? {
        failures: 0,
        windowStart: current,
        blockedUntil: 0,
        blocks: 0,
      };

      if (current - entry.windowStart >= windowMs) {
        entry.failures = 0;
        entry.windowStart = current;
      }

      entry.failures += 1;
      if (entry.failures >= limit) {
        entry.blocks += 1;
        entry.blockedUntil = current + Math.min(baseBlockMs * 2 ** (entry.blocks - 1), maxBlockMs);
        entry.failures = 0;
        entry.windowStart = current;
      }

      entries.set(key, entry);
    },

    reset(key) {
      entries.delete(key);
    },
  };
}

export type WindowLimiter = {
  /** Counts one attempt against the key and says whether it may go ahead. */
  hit(key: string): LimitDecision;
};

/**
 * A plain count per window, for limits the docs state as "N per minute per
 * game": every key gets `limit` hits in each window, and a key nobody touches
 * for a window is forgotten so the table cannot grow without end.
 */
export function createWindowLimiter(options: {
  limit: number;
  windowMs?: number;
  now?: () => number;
}): WindowLimiter {
  const limit = options.limit;
  const windowMs = options.windowMs ?? 60_000;
  const now = options.now ?? Date.now;
  const hits = new Map<string, { count: number; windowStart: number }>();

  const forgetIdle = (current: number): void => {
    for (const [key, entry] of hits) {
      if (current - entry.windowStart >= windowMs) hits.delete(key);
    }
  };

  return {
    hit(key) {
      const current = now();
      let entry = hits.get(key);
      if (!entry || current - entry.windowStart >= windowMs) {
        if (hits.size >= 10_000) forgetIdle(current);
        entry = { count: 0, windowStart: current };
        hits.set(key, entry);
      }
      entry.count += 1;
      if (entry.count <= limit) return { allowed: true };
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((entry.windowStart + windowMs - current) / 1000)),
      };
    },
  };
}
