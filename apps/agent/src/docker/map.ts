import type { AppHealth, AppLimits, AppPort, AppState, AppStatsNow } from '@hearth/shared';

export type RawContainerState = {
  Status?: string;
  ExitCode?: number;
  StartedAt?: string;
  Health?: { Status?: string };
};

/** The fields of Docker's list and inspect responses that Hearth uses. */
export type RawContainer = {
  Id: string;
  Names?: string[];
  Name?: string;
  Image: string;
  State?: string | RawContainerState;
  Status?: string;
  Ports?: { PrivatePort?: number; PublicPort?: number; Type?: string }[];
  Labels?: Record<string, string>;
  Created?: number;
  Mounts?: { Type?: string; Name?: string; Source?: string; Destination?: string; RW?: boolean }[];
  Config?: { Tty?: boolean; Env?: string[]; ExposedPorts?: Record<string, unknown> };
  HostConfig?: {
    NanoCpus?: number;
    Memory?: number;
    MemorySwap?: number;
    PidsLimit?: number | null;
  };
  NetworkSettings?: {
    Ports?: Record<string, { HostIp?: string; HostPort?: string }[] | null>;
  };
  RepoDigests?: string[];
};

export type RawStats = {
  cpu_stats?: {
    cpu_usage?: { total_usage?: number; percpu_usage?: number[] };
    system_cpu_usage?: number;
    online_cpus?: number;
  };
  precpu_stats?: {
    cpu_usage?: { total_usage?: number };
    system_cpu_usage?: number;
  };
  memory_stats?: {
    usage?: number;
    limit?: number;
    stats?: Record<string, number>;
  };
  networks?: Record<string, { rx_bytes?: number; tx_bytes?: number }>;
  blkio_stats?: {
    io_service_bytes_recursive?: { op?: string; value?: number }[] | null;
  };
};

export type ContainerSummary = {
  id: string;
  name: string;
  image: string;
  imageDigest: string | null;
  state: AppState;
  health: AppHealth;
  exitCode: number | null;
  ports: AppPort[];
  labels: Record<string, string>;
  createdAt: number | null;
  startedAt: number | null;
};

export type MountInfo = {
  type: string;
  source: string;
  destination: string;
  readOnly: boolean;
};

export type EnvEntry = { key: string; value: string; redacted: boolean };

export type ContainerDetail = ContainerSummary & {
  limits: AppLimits;
  env: EnvEntry[];
  mounts: MountInfo[];
};

export type ContainerStat = AppStatsNow & {
  rxTotal: number;
  txTotal: number;
  readTotal: number;
  writeTotal: number;
};

const STATES = new Set<AppState>(['running', 'exited', 'paused', 'created', 'restarting', 'dead']);

function inspectState(raw: RawContainer): RawContainerState {
  return typeof raw.State === 'string' ? {} : (raw.State ?? {});
}

/** `docker ps` puts health in the free-text Status column. */
export function parseHealth(status: string | undefined): AppHealth {
  if (!status) return 'none';
  if (status.includes('(healthy)')) return 'healthy';
  if (status.includes('(unhealthy)')) return 'unhealthy';
  if (status.includes('(health: starting)')) return 'starting';
  return 'none';
}

/** `docker ps` reports the code of an exited container only in this text. */
export function parseExitCode(status: string | undefined): number | null {
  const match = /Exited \((\d+)\)/.exec(status ?? '');
  return match?.[1] ? Number(match[1]) : null;
}

export function parseState(state: string | undefined): AppState {
  return STATES.has(state as AppState) ? (state as AppState) : 'dead';
}

function stateName(raw: RawContainer): string | undefined {
  return typeof raw.State === 'string' ? raw.State : raw.State?.Status;
}

function secondsToMs(seconds: number | undefined): number | null {
  return typeof seconds === 'number' && seconds > 0 ? Math.round(seconds * 1000) : null;
}

function isoToMs(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function uniquePorts(ports: AppPort[]): AppPort[] {
  const seen = new Set<string>();
  return ports.filter((port) => {
    const key = `${port.privatePort}/${port.type}:${port.publicPort ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function mapPortsFromList(ports: RawContainer['Ports']): AppPort[] {
  return uniquePorts(
    (ports ?? [])
      .filter((port) => typeof port.PrivatePort === 'number' && port.Type)
      .map((port) => ({
        privatePort: port.PrivatePort as number,
        publicPort: typeof port.PublicPort === 'number' ? port.PublicPort : null,
        type: port.Type as string,
      })),
  );
}

function mapPortsFromInspect(settings: RawContainer['NetworkSettings']): AppPort[] {
  const ports: AppPort[] = [];
  for (const [key, bindings] of Object.entries(settings?.Ports ?? {})) {
    const [portText, type = 'tcp'] = key.split('/');
    const privatePort = Number(portText);
    if (!Number.isInteger(privatePort)) continue;
    if (!bindings || bindings.length === 0) {
      ports.push({ privatePort, publicPort: null, type });
      continue;
    }
    for (const binding of bindings) {
      // A binding with no host port is an empty string, which Number() would make 0.
      const text = String(binding.HostPort ?? '');
      const publicPort = /^\d+$/.test(text) ? Number(text) : 0;
      ports.push({
        privatePort,
        publicPort: publicPort >= 1 && publicPort <= 65535 ? publicPort : null,
        type,
      });
    }
  }
  return uniquePorts(ports);
}

export function mapLimits(hostConfig: RawContainer['HostConfig']): AppLimits {
  const positive = (value: number | null | undefined): number | null =>
    typeof value === 'number' && value > 0 ? value : null;
  return {
    nanoCpus: positive(hostConfig?.NanoCpus),
    memory: positive(hostConfig?.Memory),
    memorySwap: positive(hostConfig?.MemorySwap),
    pidsLimit: positive(hostConfig?.PidsLimit),
  };
}

export function mapSummary(raw: RawContainer): ContainerSummary {
  const name = (raw.Names?.[0] ?? raw.Name ?? '').replace(/^\//, '');
  return {
    id: raw.Id,
    name,
    image: raw.Image,
    imageDigest: null,
    state: parseState(stateName(raw)),
    health: parseHealth(raw.Status),
    exitCode: parseExitCode(raw.Status),
    ports: mapPortsFromList(raw.Ports),
    labels: raw.Labels ?? {},
    createdAt: secondsToMs(raw.Created),
    startedAt: null,
  };
}

export function mapDetail(raw: RawContainer): ContainerDetail {
  const base = mapSummary(raw);
  const state = inspectState(raw);
  const digest = raw.RepoDigests?.[0];
  const health = state.Health?.Status;
  return {
    ...base,
    limits: mapLimits(raw.HostConfig),
    imageDigest: digest ? (digest.split('@')[1] ?? null) : null,
    state: parseState(state.Status),
    health:
      health === 'healthy' || health === 'unhealthy' || health === 'starting'
        ? health
        : base.health,
    exitCode: typeof state.ExitCode === 'number' ? state.ExitCode : null,
    startedAt: isoToMs(state.StartedAt),
    ports:
      raw.NetworkSettings?.Ports && Object.keys(raw.NetworkSettings.Ports).length > 0
        ? mapPortsFromInspect(raw.NetworkSettings)
        : base.ports,
    env: (raw.Config?.Env ?? []).map((entry) => {
      const at = entry.indexOf('=');
      return redactEnv(at >= 0 ? entry.slice(0, at) : entry, at >= 0 ? entry.slice(at + 1) : '');
    }),
    mounts: (raw.Mounts ?? []).map((mount) => ({
      type: mount.Type ?? 'bind',
      source: mount.Name ?? mount.Source ?? '',
      destination: mount.Destination ?? '',
      readOnly: mount.RW === false,
    })),
  };
}

/**
 * Docker returns env values verbatim. Anything whose key looks like a credential
 * leaves the machine as dots, so a screenshot of the UI is not a leak.
 */
export function redactEnv(key: string, value: string): EnvEntry {
  const secretKey =
    /PASSWORD|SECRET|TOKEN|KEY|PASS|API|AUTH|DSN|CREDENTIAL|DATABASE_URL|CONNECTION_STRING/i.test(
      key,
    );
  // A neutral key can still hold a credential in its value: a connection URL
  // with a password, or a private key pasted into an env var.
  const secretValue =
    /:\/\/[^\s/@:]+:[^\s/@]+@/.test(value) || /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(value);
  const secret = secretKey || secretValue;
  return { key, value: secret ? '••••' : value, redacted: secret };
}

/** cgroup v1 uses `cache`, v2 uses `inactive_file`; use whichever is there. */
export function mapStats(raw: RawStats, ts: number, hostMemoryBytes = 0): ContainerStat {
  const cpu = raw.cpu_stats;
  const pre = raw.precpu_stats;
  const cpuDelta = (cpu?.cpu_usage?.total_usage ?? 0) - (pre?.cpu_usage?.total_usage ?? 0);
  const systemDelta = (cpu?.system_cpu_usage ?? 0) - (pre?.system_cpu_usage ?? 0);
  const cores = cpu?.online_cpus || cpu?.cpu_usage?.percpu_usage?.length || 1;
  const cpuPct = systemDelta > 0 && cpuDelta > 0 ? (cpuDelta / systemDelta) * cores * 100 : 0;

  const memory = raw.memory_stats ?? {};
  const cache = memory.stats?.inactive_file ?? memory.stats?.cache ?? 0;
  const usage = memory.usage ?? 0;
  const limit = memory.limit ?? 0;
  // A container without a limit reports the host total, sometimes as ~2^63.
  // A "limit" that is the whole machine is no limit, so it reads as null.
  const memLimit =
    limit > 0 && limit < 1e15 && !(hostMemoryBytes > 0 && limit >= hostMemoryBytes) ? limit : null;

  const rxTotal = Object.values(raw.networks ?? {}).reduce(
    (sum, net) => sum + (net.rx_bytes ?? 0),
    0,
  );
  const txTotal = Object.values(raw.networks ?? {}).reduce(
    (sum, net) => sum + (net.tx_bytes ?? 0),
    0,
  );
  const io = raw.blkio_stats?.io_service_bytes_recursive ?? [];
  const readTotal = io
    .filter((entry) => entry.op === 'Read')
    .reduce((sum, entry) => sum + (entry.value ?? 0), 0);
  const writeTotal = io
    .filter((entry) => entry.op === 'Write')
    .reduce((sum, entry) => sum + (entry.value ?? 0), 0);

  return {
    ts,
    cpuPct: round(cpuPct),
    memUsed: Math.max(0, usage - cache),
    memLimit,
    netRxBps: 0,
    netTxBps: 0,
    blkReadBps: 0,
    blkWriteBps: 0,
    rxTotal,
    txTotal,
    readTotal,
    writeTotal,
  };
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}
