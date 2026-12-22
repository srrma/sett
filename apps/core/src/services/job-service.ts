import type { Job, JobState } from '@hearth/shared';

import { newId } from '../ids.js';
import type { EventBus } from './event-bus.js';

export type JobContext = {
  line(text: string): void;
  progress(value: number): void;
};

export type JobService = {
  create(kind: string): Job;
  line(id: string, text: string): void;
  update(
    id: string,
    patch: {
      state?: JobState;
      progress?: number;
      result?: Record<string, unknown> | null;
      error?: string | null;
    },
  ): Job | null;
  find(id: string): Job | null;
  /** Start a job and run the task in the background; failures land on the job. */
  run(kind: string, task: (context: JobContext) => Promise<Record<string, unknown> | void>): Job;
};

const KEEP_JOBS = 200;
const MAX_LOG_LINES = 2000;
const MAX_LOG_LINE_LENGTH = 2000;

/**
 * Long operations (deploy, pull, compose actions) report progress through one
 * in-memory workspace. The audit log is the durable record; job output is for
 * the person watching it happen.
 */
export function createJobService(options: { events: EventBus; now?: () => number }): JobService {
  const now = options.now ?? Date.now;
  const jobs = new Map<string, Job>();
  const order: string[] = [];

  function snapshot(job: Job): Job {
    return { ...job, log: [...job.log], result: job.result ? { ...job.result } : null };
  }

  function trim(id: string): void {
    const job = jobs.get(id);
    if (!job) return;
    if (job.log.length > MAX_LOG_LINES) {
      job.log.splice(0, job.log.length - MAX_LOG_LINES);
    }
  }

  function update(
    id: string,
    patch: {
      state?: JobState;
      progress?: number;
      result?: Record<string, unknown> | null;
      error?: string | null;
    },
  ): Job | null {
    const job = jobs.get(id);
    if (!job) return null;
    if (patch.state !== undefined) job.state = patch.state;
    if (patch.progress !== undefined) {
      job.progress = Math.min(1, Math.max(0, patch.progress));
    }
    if (patch.result !== undefined) job.result = patch.result;
    if (patch.error !== undefined) job.error = patch.error;
    job.updatedAt = now();
    options.events.publish({
      type: 'job',
      jobId: id,
      state: job.state,
      progress: job.progress,
    });
    return snapshot(job);
  }

  function create(kind: string): Job {
    const timestamp = now();
    const job: Job = {
      id: newId(),
      kind,
      state: 'running',
      progress: 0,
      log: [],
      result: null,
      error: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    jobs.set(job.id, job);
    order.push(job.id);
    while (order.length > KEEP_JOBS) {
      const oldest = order.shift();
      if (oldest) jobs.delete(oldest);
    }
    options.events.publish({
      type: 'job',
      jobId: job.id,
      state: job.state,
      progress: job.progress,
    });
    return snapshot(job);
  }

  function line(id: string, text: string): void {
    const job = jobs.get(id);
    if (!job) return;
    const trimmed = text.length > MAX_LOG_LINE_LENGTH ? text.slice(0, MAX_LOG_LINE_LENGTH) : text;
    job.log.push(trimmed);
    trim(id);
    job.updatedAt = now();
  }

  function find(id: string): Job | null {
    const job = jobs.get(id);
    return job ? snapshot(job) : null;
  }

  function run(
    kind: string,
    task: (context: JobContext) => Promise<Record<string, unknown> | void>,
  ): Job {
    const job = create(kind);
    const context: JobContext = {
      line: (text) => line(job.id, text),
      progress: (value) => {
        update(job.id, { progress: value });
      },
    };
    void (async () => {
      try {
        const result = await task(context);
        update(job.id, { state: 'done', progress: 1, result: result ?? null });
      } catch (error) {
        const message =
          error instanceof Error && error.message
            ? error.message
            : 'The operation did not finish. Check the log for details.';
        if (error instanceof Error && error.stack) {
          line(job.id, message);
        }
        update(job.id, { state: 'failed', error: message });
      }
    })();
    return snapshot(job);
  }

  return { create, line, update, find, run };
}
