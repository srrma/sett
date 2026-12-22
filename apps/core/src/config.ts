import { z } from 'zod';

/**
 * All configuration comes from the environment with a working default, so a
 * fresh install needs no file edit.
 */
export const configSchema = z.object({
  dataDir: z.string().min(1),
  stacksDir: z.string().min(1),
  listen: z.string().min(1),
  dockerSocket: z.string().min(1),
  hostProc: z.string().min(1).optional(),
  hostSys: z.string().min(1).optional(),
  bindLan: z.boolean(),
  trustProxy: z.boolean(),
  updateCheck: z.boolean(),
  retentionRaw: z.string().min(1),
  retentionRollup: z.string().min(1),
  /** Where the built web app is; the package layout answers this by default. */
  webRoot: z.string().min(1).optional(),
});

export type Config = z.infer<typeof configSchema>;

export type ListenAddress = { host: string; port: number };

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  return configSchema.parse({
    dataDir: text(env.HEARTH_DATA_DIR, '/var/lib/hearth'),
    stacksDir: text(env.HEARTH_STACKS_DIR, '/opt/hearth/stacks'),
    listen: text(env.HEARTH_LISTEN, ':8080'),
    dockerSocket: text(env.HEARTH_DOCKER_SOCKET, '/var/run/docker.sock'),
    hostProc: optionalText(env.HEARTH_HOST_PROC),
    hostSys: optionalText(env.HEARTH_HOST_SYS),
    bindLan: boolean(env.HEARTH_BIND_LAN, true),
    trustProxy: boolean(env.HEARTH_TRUST_PROXY, false),
    updateCheck: boolean(env.HEARTH_UPDATE_CHECK, false),
    retentionRaw: text(env.HEARTH_RETENTION_RAW, '7d'),
    retentionRollup: text(env.HEARTH_RETENTION_ROLLUP, '90d'),
    webRoot: optionalText(env.HEARTH_WEB_ROOT),
  });
}

/** `:8080`, `8080`, `127.0.0.1:9000`, `[::1]:9000`. */
export function parseListen(listen: string, bindLan = true): ListenAddress {
  const trimmed = listen.trim();
  const bracketed = /^\[(.+)\]:(\d+)$/.exec(trimmed);
  if (bracketed?.[1] && bracketed[2]) {
    return { host: bracketed[1], port: Number(bracketed[2]) };
  }

  const withHost = /^(.*):(\d+)$/.exec(trimmed);
  const port = withHost?.[2] ? Number(withHost[2]) : Number(trimmed);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(
      `Hearth cannot use "${listen}" as a listen address. Use a port such as ":8080".`,
    );
  }

  const explicitHost = withHost?.[1]?.trim();
  const host =
    explicitHost && explicitHost.length > 0 ? explicitHost : bindLan ? '0.0.0.0' : '127.0.0.1';
  return { host, port };
}

/** `30s`, `15m`, `7d`. Returns milliseconds. */
export function parseDuration(value: string): number {
  const match = /^(\d+)([smhd])$/.exec(value.trim());
  if (!match?.[1] || !match[2]) {
    throw new Error(`Hearth cannot read "${value}" as a duration. Use a value such as "7d".`);
  }
  const amount = Number(match[1]);
  const unit = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[
    match[2] as 's' | 'm' | 'h' | 'd'
  ];
  return amount * unit;
}

function boolean(value: string | undefined, fallback: boolean): boolean {
  const normalized = value?.trim().toLowerCase();
  if (normalized === undefined || normalized === '') return fallback;
  if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
  if (['false', '0', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

/**
 * An empty value is the same as an absent one. An env file that lists a
 * variable with nothing after the "=" should not stop Hearth from starting.
 */
function text(value: string | undefined, fallback: string): string {
  const trimmed = value?.trim();
  return trimmed ? trimmed : fallback;
}

function optionalText(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}
