import { describe, expect, it } from 'vitest';

import { createEventBus } from '../src/services/event-bus.js';
import { createJobService } from '../src/services/job-service.js';

describe('the browser event bus', () => {
  it('adds a monotonic seq and filters metrics out of the default stream', () => {
    const bus = createEventBus(() => 1234);
    const seen: unknown[] = [];
    const stop = bus.subscribe(null, (event) => seen.push(event));
    const metrics = bus.subscribe(['hostmetrics'], (event) => seen.push(event));

    const hello = bus.hello();
    expect(hello).toEqual({ type: 'hello', seq: 1, serverTime: 1234 });
    const appState = bus.publish({
      type: 'app.state',
      hostId: 'local',
      appId: 'a1',
      state: 'running',
      health: 'healthy',
    });
    expect(appState.seq).toBe(2);
    bus.publish({ type: 'host.metrics', hostId: 'local', sample: sample() });
    const notice = bus.publish({ type: 'notice', level: 'info', code: 'X', message: 'hello' });

    expect(seen.map((event) => (event as { type: string }).type)).toEqual([
      'app.state',
      'host.metrics',
      'notice',
    ]);
    expect((seen[2] as { seq: number }).seq).toBe(notice.seq);
    stop();
    metrics();
    expect(bus.subscriberCount()).toBe(0);
  });

  it('keeps delivering when one subscriber throws and unsubscribes cleanly', () => {
    const bus = createEventBus();
    const got: string[] = [];
    const stopBad = bus.subscribe(null, () => {
      throw new Error('dead socket');
    });
    const stop = bus.subscribe(null, (event) => got.push(event.type));
    bus.publish({ type: 'notice', level: 'warn', code: 'X', message: 'still here' });
    expect(got).toEqual(['notice']);
    stop();
    expect(bus.subscriberCount()).toBe(1);
    stopBad();
    expect(bus.subscriberCount()).toBe(0);
  });
});

function sample() {
  return {
    ts: 1,
    cpu: { pct: 1, cores: 1 },
    mem: { used: 1, total: 2, available: 1, pct: 50 },
    swap: null,
    disk: [],
    net: { rxBps: 0, txBps: 0, interfaces: [] },
    uptimeSec: 1,
    tempC: null,
    unavailable: [],
  };
}

describe('the job workspace', () => {
  it('runs a task, records output and progress, and emits job events', async () => {
    const bus = createEventBus();
    const events: { state: string; progress: number }[] = [];
    bus.subscribe(['job'], (event) => {
      if (event.type === 'job') events.push({ state: event.state, progress: event.progress });
    });
    const jobs = createJobService({ events: bus, now: () => 5000 });
    const job = jobs.run('stack.up', async (context) => {
      context.line('first line');
      context.progress(0.5);
      context.progress(2);
      return { stackId: 's1' };
    });
    expect(job.state).toBe('running');

    for (let i = 0; i < 100; i += 1) {
      if (jobs.find(job.id)?.state !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const done = jobs.find(job.id);
    expect(done?.state).toBe('done');
    expect(done?.progress).toBe(1);
    expect(done?.log).toEqual(['first line']);
    expect(done?.result).toEqual({ stackId: 's1' });
    expect(done?.createdAt).toBe(5000);
    expect(events.at(-1)?.state).toBe('done');
    expect(events.some((event) => event.progress === 1)).toBe(true);

    // A returned snapshot cannot corrupt the stored job.
    done?.log.push('tampered');
    expect(jobs.find(job.id)?.log).toEqual(['first line']);
  });

  it('marks a failed task with a plain message and keeps it inspectable', async () => {
    const bus = createEventBus();
    const jobs = createJobService({ events: bus });
    const job = jobs.run('stack.pull', async () => {
      throw new Error('Docker refused the image');
    });
    for (let i = 0; i < 100; i += 1) {
      if (jobs.find(job.id)?.state !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const failed = jobs.find(job.id);
    expect(failed?.state).toBe('failed');
    expect(failed?.error).toBe('Docker refused the image');
    expect(failed?.log).toContain('Docker refused the image');
  });

  it('keeps only the last 200 jobs and trims huge logs', () => {
    const bus = createEventBus();
    const jobs = createJobService({ events: bus });
    const first = jobs.create('test');
    for (let i = 0; i < 204; i += 1) jobs.create('test');
    expect(jobs.find(first.id)).toBeNull();
    const id = jobs.create('test').id;
    expect(jobs.find(id)).not.toBeNull();

    const target = jobs.run('test', async () => undefined);
    for (let i = 0; i < 2100; i += 1) jobs.line(target.id, `${i}`.padEnd(2500, 'x'));
    const stored = jobs.find(target.id);
    expect(stored?.log).toHaveLength(2000);
    expect(stored?.log[0]?.length).toBe(2000);
    expect(stored?.log.at(-1)?.length).toBe(2000);
  });
});
