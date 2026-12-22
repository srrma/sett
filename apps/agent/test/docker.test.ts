import { createDockerClient } from '../src/docker/client.js';
import { createLogDecoder, demuxDockerLog } from '../src/docker/demux.js';
import {
  mapDetail,
  mapStats,
  mapSummary,
  parseExitCode,
  parseHealth,
  parseState,
  redactEnv,
} from '../src/docker/map.js';
import { frame, startFakeDocker, type FakeDocker } from './fake-docker.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

let fake: FakeDocker;
let docker: ReturnType<typeof createDockerClient>;

beforeAll(async () => {
  fake = await startFakeDocker();
  docker = createDockerClient({ host: fake.host, port: fake.port });
});

afterAll(async () => {
  await fake.close();
});

describe('docker log demuxing', () => {
  it('demux_stdout_and_stderr_from_multiplexed_stream', () => {
    const lines = demuxDockerLog(
      Buffer.concat([frame(1, 'out\n'), frame(2, 'err\n'), frame(1, 'second line\n')]),
      false,
    );

    expect(lines).toEqual([
      { stream: 'stdout', text: 'out' },
      { stream: 'stderr', text: 'err' },
      { stream: 'stdout', text: 'second line' },
    ]);
  });

  it('raw_stream_passthrough_when_tty', () => {
    const lines = demuxDockerLog(Buffer.from('one\ntwo\n'), true);
    expect(lines.map((line) => line.text)).toEqual(['one', 'two']);
  });

  it('keeps a line together when a frame is split across chunks', () => {
    const whole = Buffer.concat([frame(1, 'hello\n'), frame(2, 'oops\n')]);
    const collected: string[] = [];
    const decoder = createLogDecoder(false, (line) =>
      collected.push(`${line.stream}:${line.text}`),
    );
    for (const byte of whole) decoder.push(Buffer.from([byte]));
    decoder.end();

    expect(collected).toEqual(['stdout:hello', 'stderr:oops']);
  });
});

describe('docker mapping', () => {
  it('reads health out of the status column and keeps unknown states honest', () => {
    expect(parseHealth('Up 2 hours (healthy)')).toBe('healthy');
    expect(parseHealth('Up 2 hours (unhealthy)')).toBe('unhealthy');
    expect(parseHealth('Up 1 second')).toBe('none');
    expect(parseState('running')).toBe('running');
    expect(parseState('whatever')).toBe('dead');
  });

  it('reads the exit code of a stopped container out of the list text', () => {
    expect(parseExitCode('Exited (3) 2 minutes ago')).toBe(3);
    expect(parseExitCode('Exited (0) 5 seconds ago')).toBe(0);
    expect(parseExitCode('Up 2 hours (healthy)')).toBeNull();
    const summary = mapSummary({
      Id: 'b'.repeat(64),
      Names: ['/crashed'],
      Image: 'busybox:1.36',
      State: 'exited',
      Status: 'Exited (137) 1 minute ago',
      Created: 1_765_000_000,
    });
    expect(summary.exitCode).toBe(137);
  });

  it('dedupes one published port bound on both IPv4 and IPv6', () => {
    const summary = mapSummary({
      Id: 'c'.repeat(64),
      Names: ['/dual'],
      Image: 'nginx:1.27-alpine',
      State: 'running',
      Status: 'Up 1 minute',
      Created: 1_765_000_000,
      Ports: [
        { PrivatePort: 80, PublicPort: 18080, Type: 'tcp' },
        { PrivatePort: 80, PublicPort: 18080, Type: 'tcp' },
        { PrivatePort: 53, PublicPort: 18053, Type: 'udp' },
        { PrivatePort: 53, PublicPort: 18053, Type: 'tcp' },
      ],
    });
    expect(summary.ports).toEqual([
      { privatePort: 80, publicPort: 18080, type: 'tcp' },
      { privatePort: 53, publicPort: 18053, type: 'udp' },
      { privatePort: 53, publicPort: 18053, type: 'tcp' },
    ]);
    const detail = mapDetail({
      Id: 'c'.repeat(64),
      Name: '/dual',
      Image: 'nginx:1.27-alpine',
      State: { Status: 'running' },
      NetworkSettings: {
        Ports: {
          '80/tcp': [
            { HostIp: '0.0.0.0', HostPort: '18080' },
            { HostIp: '::', HostPort: '18080' },
          ],
        },
      },
    });
    expect(detail.ports).toEqual([{ privatePort: 80, publicPort: 18080, type: 'tcp' }]);
  });

  it('redacts_env_values_matching_secret_keys', () => {
    expect(redactEnv('DB_PASSWORD', 'hunter2')).toEqual({
      key: 'DB_PASSWORD',
      value: '••••',
      redacted: true,
    });
    expect(redactEnv('PUBLIC_URL', 'https://home.lan')).toEqual({
      key: 'PUBLIC_URL',
      value: 'https://home.lan',
      redacted: false,
    });
    expect(redactEnv('DATABASE_URL', 'postgres://u:p@db/app').redacted).toBe(true);
    expect(redactEnv('POSTGRES_URL', 'postgres://u:secret@db/app').redacted).toBe(true);
    expect(redactEnv('CERT', '-----BEGIN RSA PRIVATE KEY-----\nabc').redacted).toBe(true);
    expect(redactEnv('GREETING', 'hello there').redacted).toBe(false);
  });

  it('inspect_response_contains_no_password', async () => {
    const detail = await docker.inspect('a'.repeat(64));
    expect(JSON.stringify(detail)).not.toContain('hunter2');
    expect(detail.env.find((entry) => entry.key === 'DB_PASSWORD')?.redacted).toBe(true);
    expect(detail.mounts[0]?.destination).toBe('/data');
    expect(detail.imageDigest).toBe('sha256:abcdef');
    expect(detail.limits).toEqual({
      nanoCpus: 500_000_000,
      memory: 536_870_912,
      memorySwap: null,
      pidsLimit: 100,
    });
  });

  it('cgroup_v2_memory_uses_inactive_file', () => {
    const stats = mapStats(
      { memory_stats: { usage: 1000, limit: 5000, stats: { inactive_file: 250 } } },
      1,
    );
    expect(stats.memUsed).toBe(750);
    expect(stats.memLimit).toBe(5000);
  });

  it('cgroup_v1_memory_uses_cache', () => {
    const stats = mapStats({ memory_stats: { usage: 1000, stats: { cache: 400 } } }, 1);
    expect(stats.memUsed).toBe(600);
  });

  it('treats the host total reported by an unlimited container as no limit', () => {
    const stats = mapStats({ memory_stats: { usage: 100, limit: 9_223_372_036_854_771_000 } }, 1);
    expect(stats.memLimit).toBeNull();
  });
});

describe('the docker client against a daemon', () => {
  it('lists containers with their compose labels and ports', async () => {
    const list = await docker.list();

    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      name: 'm2web',
      image: 'nginx:1.27-alpine',
      state: 'running',
      health: 'healthy',
      ports: [{ privatePort: 80, publicPort: 18080, type: 'tcp' }],
      labels: { 'com.docker.compose.project': 'media' },
    });
  });

  it('stops and starts a container and reports the new state', async () => {
    const id = 'a'.repeat(64);
    await docker.stop(id, 5);
    expect((await docker.list())[0]?.state).toBe('exited');

    await docker.start(id);
    expect((await docker.list())[0]?.state).toBe('running');
  });

  it('returns both output streams as plain lines', async () => {
    const lines = await docker.logs('a'.repeat(64), { tail: 10 });
    expect(lines.map((line) => `${line.stream}:${line.text}`)).toEqual([
      'stdout:out',
      'stderr:err',
      'stdout:second line',
    ]);
  });

  it('follows a log stream and stops on request', async () => {
    const lines: string[] = [];
    const follower = await docker.followLogs(
      'a'.repeat(64),
      { tail: 10 },
      {
        onLine: (line) => lines.push(line.text),
        onEnd: () => lines.push('end'),
        onError: () => lines.push('error'),
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    follower.stop();

    expect(lines).toContain('out');
    expect(lines).toContain('err');
    expect(lines).toContain('second line');
  });

  it('computes CPU from the delta, not the raw counter', async () => {
    const stats = await docker.statsOnce('a'.repeat(64));
    // (50 / 100) * 2 cores * 100
    expect(stats.cpuPct).toBe(100);
    expect(stats.memUsed).toBe(800);
    expect(stats.memLimit).toBeNull();
  });

  it('reports a missing container as a 404 error', async () => {
    await expect(docker.inspect('missing')).rejects.toMatchObject({ statusCode: 404 });
  });

  it('gives up on a daemon that never answers', async () => {
    const impatient = createDockerClient({
      host: fake.host,
      port: fake.port,
      requestTimeoutMs: 50,
    });
    await expect(impatient.statsOnce('slow')).rejects.toMatchObject({ code: 'DOCKER_TIMEOUT' });
  });
});

describe('inspect mapping', () => {
  it('does not leak an env value that looks secret', () => {
    const detail = mapDetail({
      Id: 'x',
      Name: '/x',
      Image: 'img',
      State: { Status: 'exited', ExitCode: 3 },
      Config: { Tty: false, Env: ['API_KEY=abc', 'NORMAL=visible'] },
    });
    expect(detail.env).toEqual([
      { key: 'API_KEY', value: '••••', redacted: true },
      { key: 'NORMAL', value: 'visible', redacted: false },
    ]);
    expect(detail.exitCode).toBe(3);
  });
});
