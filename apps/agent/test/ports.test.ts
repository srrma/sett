import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { listListeningPorts, parseProcNet } from '../src/net/ports.js';

const root = mkdtempSync(join(tmpdir(), 'hearth-proc-'));
mkdirSync(join(root, 'net'));
writeFileSync(
  join(root, 'net', 'tcp'),
  [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12345 1 0 100 0 0 10 0',
    '   1: 00000000:0968 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12346 1 0 100 0 0 10 0',
    '   2: 0100007F:1F91 0100007F:1F90 01 00000000:00000000 00:00000000 00000000  1000        0 12347 1 0 100 0 0 10 0',
  ].join('\n'),
);
writeFileSync(
  join(root, 'net', 'tcp6'),
  [
    '  sl  local_address rem_address   st',
    '   0: 00000000000000000000000000000000:1F90 00000000000000000000000000000000:0000 0A 0:0 0:0 0 0 0',
  ].join('\n'),
);
writeFileSync(
  join(root, 'net', 'udp'),
  [
    '  sl  local_address rem_address   st',
    '   0: 0100007F:0035 00000000:0000 07 0:0 0:0 0 0 0',
  ].join('\n'),
);

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('host listening ports', () => {
  it('reads listening TCP and bound UDP ports out of procfs', () => {
    const ports = listListeningPorts(root);
    expect(ports).toEqual([
      { port: 53, proto: 'udp' },
      { port: 2408, proto: 'tcp' },
      { port: 8080, proto: 'tcp' },
    ]);
  });

  it('ignores non-listening entries and malformed lines', () => {
    expect(
      parseProcNet(
        'header\n0: 0100007F:1F91 0100007F:1F90 01 0:0\nbad line\n1: 0100007F:ZZZZ 0:0 0A',
        'tcp',
      ),
    ).toEqual([]);
  });

  it('returns an empty list when procfs is absent', () => {
    expect(listListeningPorts(join(root, 'nope'))).toEqual([]);
  });
});
