import type { MetricSample } from '@hearth/shared';

import type { AppDatabase } from '../db/index.js';
import type { AgentClient } from '../transport/types.js';
import type { EventBus } from './event-bus.js';
import { getHost, markSeen } from './host-service.js';
import type { MetricsService } from './metrics-service.js';

export type SamplerOptions = {
  client: AgentClient;
  db: AppDatabase;
  metrics: MetricsService;
  hostId: string;
  intervalMs?: number;
  events?: EventBus;
  onError?: (error: unknown) => void;
  onSample?: (sample: MetricSample) => void;
};

export type Sampler = {
  collectNow(): Promise<MetricSample | null>;
  stop(): void;
};

/**
 * One timer per host, writing every 10 s. If a collection takes longer than the
 * interval the next tick is simply missed: samples are never queued.
 */
export function startSampler(options: SamplerOptions): Sampler {
  const intervalMs = options.intervalMs ?? 10_000;
  let busy = false;

  const collectNow = async (): Promise<MetricSample | null> => {
    if (busy) return null;
    busy = true;
    try {
      const sample = await options.client.statsOnce();
      options.metrics.record(options.hostId, sample);
      const before = getHost(options.db, options.hostId)?.status;
      const seen = Math.round(sample.ts);
      markSeen(options.db, options.hostId, 'online', seen);
      if (before !== 'online' && options.events) {
        options.events.publish({
          type: 'host.status',
          hostId: options.hostId,
          status: 'online',
          lastSeen: seen,
        });
      }
      options.onSample?.(sample);
      return sample;
    } catch (error) {
      // A failed collection is not fatal; the offline monitor turns a host
      // degraded after 30 s without a sample and offline after 90 s.
      options.onError?.(error);
      return null;
    } finally {
      busy = false;
    }
  };

  const timer = setInterval(() => {
    void collectNow();
  }, intervalMs);
  timer.unref?.();

  return {
    collectNow,
    stop() {
      clearInterval(timer);
    },
  };
}
