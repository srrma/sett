import {
  Alert,
  Button,
  Card,
  Group,
  Loader,
  Modal,
  SegmentedControl,
  SimpleGrid,
  Stack,
  Text,
  TextInput,
  Tooltip,
  Title,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { IconCopy } from '@tabler/icons-react';
import { useEffect, useState } from 'react';

import type { MetricSample } from '@sett/shared';

import { ApiError } from '../api/client';
import {
  useHost,
  useHostNow,
  useHostSeries,
  useMe,
  useRemoveHost,
  useSetupStatus,
  useUpdateHost,
} from '../api/queries';
import { copyText } from '../clipboard';
import { Shell } from '../components/Shell';
import { TimeChart } from '../components/TimeChart';
import { useAdvanced } from '../advanced';
import { StatusDot, type DotState } from '../components/StatusDot';
import { UsageBar } from '../components/UsageBar';
import {
  formatBytes,
  formatPercent,
  formatRate,
  formatUptime,
  formatWhen,
  temperatureText,
} from '../format';
import { useEventBus } from '../hooks/useEventBus';

function dotState(status: string): DotState {
  if (status === 'online') return 'online';
  if (status === 'degraded') return 'degraded';
  if (status === 'offline') return 'offline';
  return 'unknown';
}

type LabelEntry = { key: string; value: string };

const RANGE_MS = {
  '1h': 3_600_000,
  '24h': 86_400_000,
  '7d': 604_800_000,
  '30d': 2_592_000_000,
} as const;

function plainArch(arch: string | null): string | null {
  if (!arch) return null;
  const value = arch.toLowerCase();
  if (value === 'x64' || value === 'amd64' || value === 'x86_64') return '64-bit (Intel or AMD)';
  if (value === 'arm64' || value === 'aarch64') return '64-bit (ARM)';
  if (value === 'arm' || value === 'armv7l') return '32-bit (ARM)';
  return arch;
}

/** The left edge of the chart is the range asked for, not the first point. */
function windowStart(range: keyof typeof RANGE_MS): number {
  return Date.now() - RANGE_MS[range];
}

export function MachinePage() {
  const { machineId } = useParams({ from: '/machines/$machineId' });
  const [range, setRange] = useState<'1h' | '24h' | '7d' | '30d'>('1h');
  const history = useHostSeries(machineId, range);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const setup = useSetupStatus();
  const me = useMe();
  const host = useHost(machineId);
  const now = useHostNow(machineId);
  const update = useUpdateHost(machineId);
  const remove = useRemoveHost();
  const [live, setLive] = useState<MetricSample | null>(null);
  const [name, setName] = useState('');
  const [labels, setLabels] = useState<LabelEntry[]>([]);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [dirty, setDirty] = useState(false);

  const { advanced } = useAdvanced();
  useEffect(() => {
    if (setup.data?.needsAdmin) {
      void navigate({ to: '/setup' });
      return;
    }
    if (me.isError) void navigate({ to: '/login' });
  }, [setup.data?.needsAdmin, me.isError, navigate]);

  useEffect(() => {
    if (!host.data || dirty) return;
    setName(host.data.name);
    setLabels(Object.entries(host.data.labels).map(([key, value]) => ({ key, value })));
  }, [host.data, dirty]);

  useEventBus({
    topics: ['host.status', 'host.metrics'],
    onEvent: (event) => {
      if (event.type === 'host.metrics' && event.hostId === machineId) {
        setLive(event.sample);
      }
      if (event.type === 'host.status' && event.hostId === machineId) {
        void queryClient.invalidateQueries({ queryKey: ['host', machineId] });
        void queryClient.invalidateQueries({ queryKey: ['hosts'] });
      }
    },
    onGap: () => {
      void queryClient.invalidateQueries({ queryKey: ['host', machineId] });
    },
  });

  if (setup.isLoading || me.isLoading || host.isLoading) {
    return (
      <Shell>
        <Group justify="center" py="xl">
          <Loader role="status" aria-label="Loading machine" />
        </Group>
      </Shell>
    );
  }

  if (host.isError || !host.data) {
    const gone = host.error instanceof ApiError && host.error.status === 404;
    return (
      <Shell>
        <Alert color="red" title={gone ? 'That machine is not here' : 'The machine could not load'}>
          {gone
            ? 'It may have been removed. Open Machines to see what is connected now.'
            : host.error instanceof Error
              ? host.error.message
              : 'Sett could not read that machine. Try again.'}
        </Alert>
        <Button component={Link} to="/machines" variant="default" mt="md">
          Back to machines
        </Button>
      </Shell>
    );
  }

  const detail = host.data;
  const canAdmin = me.data?.permissions.canAdmin ?? false;
  const sample = live ?? now.data?.sample ?? null;
  const unavailable = sample?.unavailable ?? [];
  // The fullest filesystem is the number a person acts on; the rest stay one
  // disclosure away.
  const disks = [...(sample?.disk ?? [])].sort((a, b) => b.pct - a.pct);
  const fullest = disks[0] ?? null;

  async function save(): Promise<void> {
    const clean = labels
      .map((entry) => ({ key: entry.key.trim(), value: entry.value.trim() }))
      .filter((entry) => entry.key.length > 0);
    try {
      await update.mutateAsync({
        name: name.trim() || undefined,
        labels: Object.fromEntries(clean.map((entry) => [entry.key, entry.value])),
      });
      setDirty(false);
      notifications.show({ color: 'green', title: 'Saved', message: 'Machine details updated.' });
    } catch (error) {
      notifications.show({
        color: 'red',
        title: 'That was not saved',
        message: error instanceof Error ? error.message : 'Try again in a moment.',
      });
    }
  }

  async function removeHost(): Promise<void> {
    try {
      await remove.mutateAsync({ hostId: detail.id });
      void navigate({ to: '/machines' });
    } catch (error) {
      notifications.show({
        color: 'red',
        title: 'The machine was not removed',
        message: error instanceof Error ? error.message : 'Try again in a moment.',
      });
    } finally {
      setConfirmRemove(false);
    }
  }

  return (
    <Shell>
      <Stack gap="md">
        <Button component={Link} to="/machines" variant="subtle" size="compact-sm" w="fit-content">
          ← All machines
        </Button>

        <Group justify="space-between" align="flex-start">
          <Stack gap={4}>
            <h1 className="sett-page-title">{detail.name}</h1>
            <Group gap="sm">
              <StatusDot state={dotState(detail.status)} />
              <Text size="sm" c="dimmed">
                {detail.kind === 'local' ? 'This machine' : 'Remote machine'}
              </Text>
            </Group>
          </Stack>
          {canAdmin && detail.kind !== 'local' ? (
            <Button variant="light" color="red" onClick={() => setConfirmRemove(true)}>
              Remove
            </Button>
          ) : null}
        </Group>

        {detail.status !== 'online' ? (
          <Alert
            color={detail.status === 'degraded' ? 'yellow' : 'gray'}
            title="This machine is not answering"
          >
            {detail.status === 'degraded'
              ? 'The readings are old. Sett is still waiting for the machine to answer.'
              : `Last seen ${formatWhen(detail.lastSeenAt)}. Nothing was deleted.`}
          </Alert>
        ) : null}

        {now.isError && !sample ? (
          <Alert color="yellow" title="The numbers stopped coming in">
            Sett could not read this machine just now. Reload the page to try again.
          </Alert>
        ) : null}

        {!sample ? (
          <Text size="sm" c="dimmed">
            Waiting for the first reading from this machine.
          </Text>
        ) : (
          <div className="sett-card">
            <div className="sett-card-head">
              <span className="sett-card-title">Right now</span>
              <Text size="xs" c="dimmed">
                Uptime {formatUptime(sample.uptimeSec)}
              </Text>
            </div>
            <div style={{ padding: 14 }}>
              <SimpleGrid cols={{ base: 1, sm: 3 }} spacing="md">
                <UsageBar label="Memory" used={sample.mem.used} total={sample.mem.total} />
                {sample.swap === null ? (
                  <div>
                    <div className="sett-fact-label">Swap</div>
                    <div className="sett-fact-sub">None configured on this machine</div>
                  </div>
                ) : (
                  <UsageBar label="Swap" used={sample.swap?.used} total={sample.swap?.total} />
                )}
                {fullest === null ? (
                  <div>
                    <div className="sett-fact-label">Storage</div>
                    <div className="sett-fact-sub">No fixed disks reported</div>
                  </div>
                ) : (
                  <UsageBar
                    label="Storage"
                    used={fullest.used}
                    total={fullest.total}
                    detail={`${fullest.mount} · fullest of ${disks.length} ${disks.length === 1 ? 'filesystem' : 'filesystems'}`}
                  />
                )}
              </SimpleGrid>

              {disks.length > 1 ? (
                <details style={{ marginTop: 8 }}>
                  <summary>
                    <Text component="span" size="xs" c="dimmed">
                      Show every filesystem
                    </Text>
                  </summary>
                  <Stack gap={6} mt={8}>
                    {disks.slice(1).map((disk) => (
                      <UsageBar
                        key={disk.mount}
                        label={disk.mount}
                        used={disk.used}
                        total={disk.total}
                      />
                    ))}
                  </Stack>
                </details>
              ) : null}

              <div className="sett-facts" style={{ marginTop: 14 }}>
                <div>
                  <div className="sett-fact-label">CPU now</div>
                  <div className="sett-fact-value">{formatPercent(sample.cpu.pct)}</div>
                  <div className="sett-fact-sub">
                    {sample.cpu.cores} {sample.cpu.cores === 1 ? 'core' : 'cores'}
                    {sample.cpu.load1 !== undefined ? ` · load ${sample.cpu.load1.toFixed(2)}` : ''}
                  </div>
                </div>
                <div>
                  <div className="sett-fact-label">Network</div>
                  <div className="sett-fact-value">↓ {formatRate(sample.net.rxBps)}</div>
                  <div className="sett-fact-sub">↑ {formatRate(sample.net.txBps)}</div>
                </div>
                <div>
                  <div className="sett-fact-label">Temperature</div>
                  <div className="sett-fact-value">{temperatureText(sample.tempC)}</div>
                  <div className="sett-fact-sub">
                    {unavailable.includes('tempC') ? 'not reported' : 'hottest sensor'}
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}

        <Card withBorder radius="md" padding="md">
          <Group justify="space-between" mb="sm" wrap="wrap">
            <Title order={3}>History</Title>
            <SegmentedControl
              value={range}
              onChange={(value) => setRange(value as typeof range)}
              data={[
                { label: '1 hour', value: '1h' },
                { label: '24 hours', value: '24h' },
                { label: '7 days', value: '7d' },
                { label: '30 days', value: '30d' },
              ]}
            />
          </Group>
          {history.isError ? (
            <Alert color="yellow" title="The history could not be loaded">
              Reload the page to try again.
            </Alert>
          ) : history.isLoading ? (
            <Loader aria-label="Loading history" />
          ) : (
            <SimpleGrid cols={{ base: 1, lg: 2 }} spacing="lg">
              <TimeChart
                series={[
                  {
                    label: 'CPU',
                    color: 'var(--mantine-color-blue-5)',
                    points: (history.data?.points ?? []).map((point) => ({
                      ts: point.ts,
                      value: point.cpuPct,
                    })),
                  },
                ]}
                start={windowStart(range)}
                end={Date.now()}
                unit="%"
                yMax={100}
                height={160}
              />
              <TimeChart
                series={[
                  {
                    label: 'Memory',
                    color: 'var(--mantine-color-teal-5)',
                    points: (history.data?.points ?? []).map((point) => ({
                      ts: point.ts,
                      value: point.memPct,
                    })),
                  },
                ]}
                start={windowStart(range)}
                end={Date.now()}
                unit="%"
                yMax={100}
                height={160}
              />
              <TimeChart
                series={[
                  {
                    label: 'Download',
                    color: 'var(--mantine-color-blue-5)',
                    points: (history.data?.points ?? []).map((point) => ({
                      ts: point.ts,
                      value: point.netRxBps === null ? null : (point.netRxBps * 8) / 1_000_000,
                    })),
                  },
                  {
                    label: 'Upload',
                    color: 'var(--mantine-color-grape-5)',
                    points: (history.data?.points ?? []).map((point) => ({
                      ts: point.ts,
                      value: point.netTxBps === null ? null : (point.netTxBps * 8) / 1_000_000,
                    })),
                  },
                ]}
                start={windowStart(range)}
                end={Date.now()}
                unit=" Mbit/s"
                height={160}
                formatValue={(value) => value.toFixed(1)}
              />
              <TimeChart
                series={[
                  {
                    label: 'Fullest disk',
                    color: 'var(--mantine-color-orange-5)',
                    points: (history.data?.points ?? []).map((point) => ({
                      ts: point.ts,
                      value:
                        point.disk.length === 0
                          ? null
                          : Math.max(...point.disk.map((disk) => disk.pct)),
                    })),
                  },
                ]}
                start={windowStart(range)}
                end={Date.now()}
                unit="%"
                yMax={100}
                height={160}
              />
            </SimpleGrid>
          )}
        </Card>

        <Card withBorder radius="md" padding="md">
          <Group justify="space-between" mb="sm" wrap="wrap">
            <Title order={3}>About this machine</Title>
            {advanced ? (
              <Tooltip label="Copy this machine’s id">
                <Button
                  variant="default"
                  size="compact-xs"
                  leftSection={<IconCopy size={14} />}
                  onClick={() => {
                    void copyText(detail.id).then((copied) =>
                      notifications.show(
                        copied
                          ? { color: 'green', message: 'Machine id copied.' }
                          : {
                              color: 'red',
                              message:
                                'This browser refused the clipboard. Select the id and copy it yourself.',
                            },
                      ),
                    );
                  }}
                >
                  Copy id
                </Button>
              </Tooltip>
            ) : null}
          </Group>

          <Text size="xs" fw={600} tt="uppercase" c="dimmed" mb={6}>
            The machine
          </Text>
          <SimpleGrid cols={{ base: 1, xs: 2, md: 3 }}>
            <Detail
              label="Operating system"
              value={[detail.osName, detail.osVersion].filter(Boolean).join(' ') || null}
            />
            <Detail label="Kernel" value={detail.kernel} />
            <Detail label="Architecture" value={plainArch(detail.arch)} />
            <Detail label="Processor" value={detail.cpuModel} />
            <Detail
              label="Cores"
              value={detail.cpuCores === null ? null : String(detail.cpuCores)}
            />
            <Detail
              label="Memory"
              value={detail.memTotal === null ? null : formatBytes(detail.memTotal)}
            />
          </SimpleGrid>

          <Text size="xs" fw={600} tt="uppercase" c="dimmed" mt="md" mb={6}>
            Sett’s record
          </Text>
          <SimpleGrid cols={{ base: 1, xs: 2, md: 3 }}>
            <Detail label="Status" value={detail.status} />
            <Detail
              label="Last seen"
              value={
                detail.lastSeenAt === null
                  ? null
                  : `${formatWhen(detail.lastSeenAt)} · ${new Date(detail.lastSeenAt).toLocaleString()}`
              }
            />
            <Detail
              label="Maintenance"
              value={detail.maintenance ? 'On: actions are paused' : 'Off'}
            />
            {advanced ? <Detail label="Machine id" value={detail.id} mono /> : null}
          </SimpleGrid>

          {advanced ? (
            <>
              <Text size="xs" fw={600} tt="uppercase" c="dimmed" mt="md" mb={6}>
                Software
              </Text>
              <SimpleGrid cols={{ base: 1, xs: 2, md: 3 }}>
                <Detail label="Docker" value={detail.dockerVersion} />
                <Detail label="Compose" value={detail.composeVersion} />
              </SimpleGrid>
            </>
          ) : null}
        </Card>

        {canAdmin ? (
          <Card withBorder radius="md" padding="md">
            <Title order={3} mb="sm">
              Name and labels
            </Title>
            <Stack gap="sm">
              <TextInput
                label="Name"
                value={name}
                onChange={(event) => {
                  setName(event.currentTarget.value);
                  setDirty(true);
                }}
              />
              {labels.map((entry, index) => (
                <Group key={index} align="flex-end" gap="xs">
                  <TextInput
                    label={index === 0 ? 'Label' : undefined}
                    placeholder="role"
                    value={entry.key}
                    onChange={(event) => {
                      const next = [...labels];
                      next[index] = { ...entry, key: event.currentTarget.value };
                      setLabels(next);
                      setDirty(true);
                    }}
                  />
                  <TextInput
                    label={index === 0 ? 'Value' : undefined}
                    placeholder="storage"
                    value={entry.value}
                    onChange={(event) => {
                      const next = [...labels];
                      next[index] = { ...entry, value: event.currentTarget.value };
                      setLabels(next);
                      setDirty(true);
                    }}
                  />
                  <Button
                    variant="subtle"
                    size="compact-sm"
                    onClick={() => {
                      setLabels(labels.filter((_, item) => item !== index));
                      setDirty(true);
                    }}
                  >
                    Remove
                  </Button>
                </Group>
              ))}
              <Group>
                <Button
                  variant="default"
                  size="xs"
                  onClick={() => {
                    setLabels([...labels, { key: '', value: '' }]);
                    setDirty(true);
                  }}
                >
                  Add label
                </Button>
                <Button
                  size="xs"
                  onClick={() => void save()}
                  loading={update.isPending}
                  disabled={!dirty}
                >
                  Save
                </Button>
              </Group>
            </Stack>
          </Card>
        ) : detail.labels && Object.keys(detail.labels).length > 0 ? (
          <Card withBorder radius="md" padding="md">
            <Title order={3} mb="sm">
              Labels
            </Title>
            {Object.entries(detail.labels).map(([key, value]) => (
              <Text key={key} size="sm">
                {key}: {value}
              </Text>
            ))}
          </Card>
        ) : null}

        <Modal
          closeButtonProps={{ 'aria-label': 'Close' }}
          opened={confirmRemove}
          onClose={() => setConfirmRemove(false)}
          title={`Remove ${detail.name}?`}
        >
          <Stack gap="md">
            <Text size="sm">
              Sett stops managing this machine and forgets its connection. Containers on the machine
              are not touched.
            </Text>
            <Group justify="flex-end">
              <Button variant="default" onClick={() => setConfirmRemove(false)}>
                Cancel
              </Button>
              <Button color="red" onClick={() => void removeHost()} loading={remove.isPending}>
                Remove machine
              </Button>
            </Group>
          </Stack>
        </Modal>
      </Stack>
    </Shell>
  );
}

function Detail({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string | null;
  mono?: boolean;
}) {
  return (
    <Stack gap={2}>
      <Text size="xs" c="dimmed">
        {label}
      </Text>
      <Text size="sm" ff={mono ? 'monospace' : undefined}>
        {value ?? 'Not reported'}
      </Text>
    </Stack>
  );
}
