import { describe, expect, it } from 'vitest';

import { openDatabase } from '../src/db/index.js';
import { hosts } from '../src/db/schema.js';
import { LOCAL_HOST_ID, ensureLocalHost, getHost } from '../src/services/host-service.js';

const metadata = {
  os: 'Debian GNU/Linux 12',
  kernel: '6.1.0-28-amd64',
  arch: 'x64',
  cpuModel: 'Test CPU',
  cores: 4,
  memTotal: 16_000_000_000,
  dockerVersion: '27.3.1',
  composeVersion: '2.29.7',
  hostname: 'homelab',
};

describe('the local host row', () => {
  it('is created once with kind local', () => {
    const { db } = openDatabase(':memory:');
    ensureLocalHost(db, metadata, 1000);
    ensureLocalHost(db, metadata, 2000);

    const rows = db.select().from(hosts).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind).toBe('local');
    expect(rows[0]?.cpuCores).toBe(4);
  });

  it('keeps the display name it was given at first boot', () => {
    const { db } = openDatabase(':memory:');
    ensureLocalHost(db, metadata);
    expect(getHost(db, LOCAL_HOST_ID)?.name).toBe('homelab');

    // A renamed machine (or a later user-chosen name) must not be overwritten
    // by the hostname on the next start.
    ensureLocalHost(db, { ...metadata, hostname: 'renamed' });
    expect(getHost(db, LOCAL_HOST_ID)?.name).toBe('homelab');
  });

  it('starts the row even when the machine cannot describe itself yet', () => {
    const { db } = openDatabase(':memory:');
    ensureLocalHost(db, null);
    expect(getHost(db, LOCAL_HOST_ID)?.name).toBe('this-machine');
  });
});
