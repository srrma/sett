import { describe, expect, it } from 'vitest';

import { loadConfig, parseDuration, parseListen } from '../src/config.js';

describe('configuration', () => {
  it('uses the documented defaults', () => {
    const config = loadConfig({});
    expect(config).toEqual({
      dataDir: '/var/lib/hearth',
      stacksDir: '/opt/hearth/stacks',
      listen: ':8080',
      dockerSocket: '/var/run/docker.sock',
      hostProc: undefined,
      hostSys: undefined,
      bindLan: true,
      trustProxy: false,
      updateCheck: false,
      retentionRaw: '7d',
      retentionRollup: '90d',
    });
  });

  it('reads the environment', () => {
    const config = loadConfig({
      HEARTH_DATA_DIR: '/srv/hearth',
      HEARTH_BIND_LAN: 'false',
      HEARTH_HOST_PROC: '/host/proc',
      HEARTH_RETENTION_RAW: '14d',
    });
    expect(config.dataDir).toBe('/srv/hearth');
    expect(config.bindLan).toBe(false);
    expect(config.hostProc).toBe('/host/proc');
    expect(config.retentionRaw).toBe('14d');
  });

  it('parses listen addresses', () => {
    expect(parseListen(':8080')).toEqual({ host: '0.0.0.0', port: 8080 });
    expect(parseListen(':8080', false)).toEqual({ host: '127.0.0.1', port: 8080 });
    expect(parseListen('127.0.0.1:9000')).toEqual({ host: '127.0.0.1', port: 9000 });
    expect(parseListen('8080')).toEqual({ host: '0.0.0.0', port: 8080 });
    expect(parseListen('[::1]:9000')).toEqual({ host: '::1', port: 9000 });
  });

  it('rejects a listen address it cannot use, in plain words', () => {
    expect(() => parseListen('nope')).toThrow(/listen address/);
    expect(() => parseListen(':99999')).toThrow(/listen address/);
  });

  it('parses durations', () => {
    expect(parseDuration('30s')).toBe(30_000);
    expect(parseDuration('15m')).toBe(900_000);
    expect(parseDuration('7d')).toBe(604_800_000);
    expect(() => parseDuration('soon')).toThrow(/duration/);
  });

  it('treats an empty value as absent, so an env file with "KEY=" still starts', () => {
    const config = loadConfig({
      HEARTH_HOST_PROC: '',
      HEARTH_HOST_SYS: '   ',
      HEARTH_LISTEN: '',
      HEARTH_DATA_DIR: '',
    });
    expect(config.hostProc).toBeUndefined();
    expect(config.hostSys).toBeUndefined();
    expect(config.listen).toBe(':8080');
    expect(config.dataDir).toBe('/var/lib/hearth');
  });

  it('reads a boolean whatever the capitalisation', () => {
    expect(loadConfig({ HEARTH_BIND_LAN: 'False' }).bindLan).toBe(false);
    expect(loadConfig({ HEARTH_BIND_LAN: 'TRUE' }).bindLan).toBe(true);
    expect(loadConfig({ HEARTH_BIND_LAN: 'no' }).bindLan).toBe(false);
    expect(loadConfig({ HEARTH_BIND_LAN: 'nonsense' }).bindLan).toBe(true);
    expect(loadConfig({ HEARTH_TRUST_PROXY: 'true' }).trustProxy).toBe(true);
  });
});
