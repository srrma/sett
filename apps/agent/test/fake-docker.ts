import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export type FakeContainer = {
  Id: string;
  Names: string[];
  Image: string;
  State: string;
  Status: string;
  Ports: { PrivatePort: number; PublicPort?: number; Type: string }[];
  Labels: Record<string, string>;
  Created: number;
};

export type FakeDocker = {
  host: string;
  port: number;
  containers: Map<string, FakeContainer>;
  logs: Buffer;
  stats: unknown;
  calls: string[];
  close(): Promise<void>;
};

/** Docker's multiplexed log framing: stream byte, three zeroes, big-endian size. */
export function frame(stream: 1 | 2, text: string): Buffer {
  const payload = Buffer.from(text);
  const header = Buffer.alloc(8);
  header.writeUInt8(stream, 0);
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

export function startFakeDocker(): Promise<FakeDocker> {
  const container: FakeContainer = {
    Id: 'a'.repeat(64),
    Names: ['/m2web'],
    Image: 'nginx:1.27-alpine',
    State: 'running',
    Status: 'Up 2 hours (healthy)',
    Ports: [{ PrivatePort: 80, PublicPort: 18080, Type: 'tcp' }],
    Labels: {
      'com.docker.compose.project': 'media',
      'com.docker.compose.project.working_dir': '/srv/media',
    },
    Created: 1_765_000_000,
  };
  // `slow` is reachable by inspect but is never in the list.
  const slow = { ...container, Id: 'slow', Names: ['/slow'], Status: 'Up 2 hours' };
  const containers = new Map([[container.Id, { ...container }]]);
  const calls: string[] = [];

  const fake: Omit<FakeDocker, 'host' | 'port' | 'close'> & { close?: () => Promise<void> } = {
    containers,
    calls,
    logs: Buffer.concat([frame(1, 'out\n'), frame(2, 'err\n'), frame(1, 'second line\n')]),
    stats: {
      cpu_stats: {
        cpu_usage: { total_usage: 150, percpu_usage: [75, 75] },
        system_cpu_usage: 1000,
        online_cpus: 2,
      },
      precpu_stats: { cpu_usage: { total_usage: 100 }, system_cpu_usage: 900 },
      memory_stats: { usage: 1000, limit: 0, stats: { inactive_file: 200 } },
      networks: { eth0: { rx_bytes: 1000, tx_bytes: 500 } },
      blkio_stats: {
        io_service_bytes_recursive: [
          { op: 'Read', value: 10 },
          { op: 'Write', value: 20 },
        ],
      },
    },
  };

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://fake');
    calls.push(`${request.method} ${url.pathname}`);
    response.setHeader('content-type', 'application/json');

    if (url.pathname === '/_ping') {
      response.end('OK');
      return;
    }

    if (url.pathname === '/containers/json') {
      response.end(JSON.stringify([...containers.values()]));
      return;
    }

    const match = /^\/containers\/([^/]+)(\/.*)?$/.exec(url.pathname);
    if (!match?.[1]) {
      response.statusCode = 404;
      response.end(JSON.stringify({ message: 'not found' }));
      return;
    }
    const id = decodeURIComponent(match[1]);
    const action = match[2] ?? '';
    const found = containers.get(id) ?? (id === 'slow' ? slow : undefined);
    if (!found) {
      response.statusCode = 404;
      response.end(JSON.stringify({ message: `No such container: ${id}` }));
      return;
    }

    if (request.method === 'GET' && (action === '' || action === '/json')) {
      response.end(JSON.stringify(inspectOf(found, fake.stats)));
      return;
    }
    if (request.method === 'GET' && action === '/logs') {
      response.setHeader('content-type', 'application/vnd.docker.raw-stream');
      if (url.searchParams.get('follow') === '1') {
        response.write(fake.logs.subarray(0, 10));
        response.end(fake.logs.subarray(10));
      } else {
        response.end(fake.logs);
      }
      return;
    }
    // `slow` stands in for a daemon that accepts the request and never
    // answers; the client must give up instead of holding the caller.
    if (id === 'slow' && (action === '/stats' || action === '/logs')) return;
    if (request.method === 'GET' && action === '/stats') {
      response.end(JSON.stringify(fake.stats));
      return;
    }
    if (request.method === 'POST' && action === '/start') {
      found.State = 'running';
      found.Status = 'Up 1 second';
      response.statusCode = 204;
      response.end();
      return;
    }
    if (request.method === 'POST' && action === '/stop') {
      found.State = 'exited';
      found.Status = 'Exited (0) 1 second ago';
      response.statusCode = 204;
      response.end();
      return;
    }
    if (request.method === 'POST' && action === '/restart') {
      found.State = 'running';
      response.statusCode = 204;
      response.end();
      return;
    }
    if (request.method === 'POST' && action === '/pause') {
      found.State = 'paused';
      response.statusCode = 204;
      response.end();
      return;
    }
    if (request.method === 'POST' && action === '/unpause') {
      found.State = 'running';
      response.statusCode = 204;
      response.end();
      return;
    }
    if (request.method === 'DELETE' && action === '') {
      containers.delete(id);
      response.statusCode = 204;
      response.end();
      return;
    }

    response.statusCode = 404;
    response.end(JSON.stringify({ message: 'not found' }));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      resolve({
        ...fake,
        host: '127.0.0.1',
        port: address.port,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}

function inspectOf(container: FakeContainer, stats: unknown): unknown {
  void stats;
  return {
    Id: container.Id,
    Name: container.Names[0],
    Image: container.Image,
    Created: new Date(container.Created * 1000).toISOString(),
    State: {
      Status: container.State,
      ExitCode: 0,
      StartedAt: new Date().toISOString(),
      Health: { Status: 'healthy' },
    },
    Config: {
      Tty: false,
      Env: ['PATH=/usr/bin', 'DB_PASSWORD=hunter2', 'PUBLIC_URL=https://home.lan'],
    },
    HostConfig: { NanoCpus: 500_000_000, Memory: 536_870_912, MemorySwap: 0, PidsLimit: 100 },
    NetworkSettings: { Ports: { '80/tcp': [{ HostIp: '0.0.0.0', HostPort: '18080' }] } },
    Mounts: [{ Type: 'volume', Name: 'data', Destination: '/data', RW: true }],
    RepoDigests: ['nginx@sha256:abcdef'],
  };
}

export type { IncomingMessage, ServerResponse };
