import type { Config } from '../config.js';
import type { AppDatabase } from '../db/index.js';
import type { RateLimiter } from '../security/rate-limit.js';
import type { HubKey } from '../security/agent-keys.js';
import type { AppService } from '../services/app-service.js';
import type { AlertService } from '../services/alert-service.js';
import type { EventBus } from '../services/event-bus.js';
import type { GameService } from '../services/game-service.js';
import type { JobService } from '../services/job-service.js';
import type { MetricsService } from '../services/metrics-service.js';
import type { MonitorService } from '../services/monitor-service.js';
import type { NotificationService } from '../services/notification-service.js';
import type { StackService } from '../services/stack-service.js';
import type { UpdateService } from '../services/update-service.js';
import type { HostRegistry } from '../transport/registry.js';
import type { AgentClient } from '../transport/types.js';
import type { AgentHub } from '../ws/agent.js';

/** The M7 operations services, together because their routes travel together. */
export type OpsServices = {
  monitors: MonitorService;
  alerts: AlertService;
  notifications: NotificationService;
  updates: UpdateService;
};

/** Everything a route needs. Built once at boot, never mutated afterwards. */
export type AppContext = {
  config: Config;
  db: AppDatabase;
  secretKey: Buffer;
  metrics: MetricsService;
  /** Local-host services kept for backwards-compatible callers and tests. */
  apps: AppService;
  stacks: StackService;
  /** Game servers on this host; absent only when the game layer failed to start. */
  games?: GameService;
  jobs: JobService;
  events: EventBus;
  agent: AgentClient;
  registry: HostRegistry;
  hubKey: HubKey;
  agentHub: AgentHub;
  limiter: RateLimiter;
  version: string;
  /** Monitors, alerts, notifications and update checks; absent in minimal tests. */
  ops?: OpsServices;
  /** Where the built web app lives, or null when it has not been built. */
  webRoot: string | null;
};
