import {
  Alert,
  Badge,
  Button,
  Card,
  Grid,
  Group,
  Loader,
  SimpleGrid,
  Stack,
  Text,
  Title,
} from '@mantine/core';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import type { MetricSample } from '@hearth/shared';

import { useEvents, useHostNow, useHosts, useMe, useSetupStatus, useUpdates } from '../api/queries';
import { MetricCard } from '../components/MetricCard';
import { GettingStarted } from '../components/GettingStarted';
import { Shell } from '../components/Shell';
import { StatusDot, type DotState } from '../components/StatusDot';
import { UsageBar, diskDetail } from '../components/UsageBar';
import { formatPercent, formatRate, formatUptime, formatWhen, temperatureText } from '../format';
import { useEventBus } from '../hooks/useEventBus';

export function Home() {
  const navigate = useNavigate();
  const setup = useSetupStatus();
  const me = useMe();
  const hosts = useHosts();
  // The machine Hearth runs on first; the others are listed beside it.
  const host = hosts.data?.find((entry) => entry.kind === 'local') ?? hosts.data?.[0] ?? null;
  const others = (hosts.data ?? []).filter((entry) => entry.id !== host?.id);
  const now = useHostNow(host?.id ?? null);
  const updates = useUpdates();
  const activity = useEvents(8);
  const [live, setLive] = useState<{ hostId: string; sample: MetricSample } | null>(null);
  const [cpuSeries, setCpuSeries] = useState<number[]>([]);
  const busState = useEventBus({
    enabled: host !== null,
    topics: ['hostmetrics'],
    onEvent: (event) => {
      if (event.type === 'host.metrics' && host && event.hostId === host.id) {
        setLive({ hostId: host.id, sample: event.sample });
      }
    },
  });

  useEffect(() => {
    // Ordered on purpose: on a fresh machine both facts are true, and the
    // account comes first.
    if (setup.data?.needsAdmin) {
      void navigate({ to: '/setup' });
      return;
    }
    if (me.isError) void navigate({ to: '/login' });
  }, [setup.data?.needsAdmin, me.isError, navigate]);

  const liveSample = live && live.hostId === host?.id ? live : null;
  const sample = liveSample ? liveSample.sample : (now.data?.sample ?? null);
  const stale = liveSample ? busState !== 'live' : (now.data?.stale ?? false);
  const lastSeenAt = liveSample ? liveSample.sample.ts : (now.data?.lastSeenAt ?? null);

  useEffect(() => {
    const pct = sample?.cpu.pct;
    if (typeof pct !== 'number') return;
    setCpuSeries((history) => [...history, pct].slice(-60));
    // Each reading has its own timestamp; the value itself is read once per ts.
  }, [sample?.ts]);

  if (setup.isLoading || me.isLoading) {
    return (
      <Shell>
        <Group justify="center" py="xl">
          <Loader role="status" aria-label="Loading Hearth" />
        </Group>
      </Shell>
    );
  }

  const unavailable = sample?.unavailable ?? [];
  const status: DotState = (() => {
    if (!host) return 'unknown';
    if (host.status === 'online') return 'online';
    if (host.status === 'degraded') return 'degraded';
    return host.status === 'offline' ? 'offline' : 'unknown';
  })();

  const attention = host && host.status !== 'online';

  return (
    <Shell>
      <Stack gap="md">
        <Card withBorder radius="md" padding="sm">
          <Group gap="md">
            <StatusDot state={status} />
            <Text size="sm" c="dimmed">
              {attention
                ? '1 thing needs attention'
                : `All good · ${hosts.data?.length ?? 0} ${hosts.data?.length === 1 ? 'machine' : 'machines'}`}
            </Text>
          </Group>
        </Card>

        {hosts.isError ? (
          <Alert color="red" title="Hearth cannot reach its own data">
            The dashboard could not load. Reload the page; if it keeps happening, check the log on
            the machine.
          </Alert>
        ) : null}

        {now.isError && !sample ? (
          <Alert color="yellow" title="The numbers stopped coming in">
            Hearth could not read this machine just now. Reload the page to try again.
          </Alert>
        ) : null}

        {busState === 'disconnected' ? (
          <Alert color="yellow" title="Live updates paused">
            The connection to Hearth dropped. The page reconnects by itself in a few seconds.
          </Alert>
        ) : null}

        <GettingStarted />

        {!hosts.isLoading && !host ? (
          <Card withBorder radius="md" padding="lg">
            <Title order={2}>Hearth is starting</Title>
            <Text c="dimmed" size="sm">
              The first reading from this machine appears within a few seconds.
            </Text>
          </Card>
        ) : null}

        {host ? (
          <Card withBorder radius="md" padding="md">
            <Stack gap="md">
              <Group justify="space-between" align="baseline">
                <Title order={2}>{host.name}</Title>
                <Text size="xs" c="dimmed">
                  {stale
                    ? `Last reading ${formatWhen(lastSeenAt ?? undefined)}`
                    : `Uptime ${formatUptime(sample?.uptimeSec)}`}
                </Text>
              </Group>

              {stale && sample === null ? (
                <Text size="sm" c="dimmed">
                  Waiting for the first reading.
                </Text>
              ) : (
                <>
                  <SimpleGrid cols={{ base: 1, xs: 2, md: 3 }}>
                    <MetricCard
                      label="CPU"
                      value={formatPercent(sample?.cpu.pct)}
                      series={cpuSeries}
                      sub={
                        sample?.cpu.cores
                          ? `${sample.cpu.cores} ${sample.cpu.cores === 1 ? 'core' : 'cores'}`
                          : undefined
                      }
                    />
                    <UsageBar
                      label="Memory"
                      used={sample?.mem.used ?? null}
                      total={sample?.mem.total ?? null}
                    />
                    {sample && sample.swap === null ? (
                      <MetricCard
                        label="Swap"
                        value="—"
                        unavailableReason="No swap is configured on this machine."
                      />
                    ) : (
                      <UsageBar
                        label="Swap"
                        used={sample?.swap?.used ?? null}
                        total={sample?.swap?.total ?? null}
                      />
                    )}
                  </SimpleGrid>

                  <Grid>
                    <Grid.Col span={{ base: 12, md: 6 }}>
                      <Stack gap="md">
                        {(sample?.disk ?? []).length === 0 ? (
                          <Text size="sm" c="dimmed">
                            No fixed disks are reported on this machine.
                          </Text>
                        ) : (
                          (sample?.disk ?? []).map((disk) => (
                            <UsageBar
                              key={disk.mount}
                              label={disk.mount}
                              used={disk.used}
                              total={disk.total}
                              detail={diskDetail(disk.readBps, disk.writeBps)}
                            />
                          ))
                        )}
                      </Stack>
                    </Grid.Col>

                    <Grid.Col span={{ base: 12, md: 6 }}>
                      <SimpleGrid cols={2}>
                        <MetricCard
                          label="Download"
                          value={formatRate(sample?.net.rxBps)}
                          sub="from the network"
                        />
                        <MetricCard
                          label="Upload"
                          value={formatRate(sample?.net.txBps)}
                          sub="to the network"
                        />
                        <MetricCard
                          label="Temperature"
                          value={temperatureText(sample?.tempC)}
                          unavailableReason={
                            unavailable.includes('tempC')
                              ? 'This machine does not report a temperature.'
                              : undefined
                          }
                        />
                      </SimpleGrid>
                    </Grid.Col>
                  </Grid>
                </>
              )}
            </Stack>
          </Card>
        ) : null}

        {others.length > 0 ? (
          <Card withBorder radius="md" padding="md">
            <Text fw={600} mb="xs">
              Other machines
            </Text>
            <Stack gap="xs">
              {others.map((entry) => (
                <Group key={entry.id} justify="space-between" wrap="nowrap" gap="sm">
                  <StatusDot
                    state={
                      entry.status === 'online'
                        ? 'online'
                        : entry.status === 'degraded'
                          ? 'degraded'
                          : entry.status === 'offline'
                            ? 'offline'
                            : 'unknown'
                    }
                    label={entry.name}
                  />
                  <Text size="sm" c="dimmed" style={{ flex: 1 }} ta="right">
                    {entry.metrics
                      ? `CPU ${formatPercent(entry.metrics.cpuPct)} · Memory ${formatPercent(entry.metrics.memPct)}`
                      : `Last seen ${formatWhen(entry.lastSeenAt ?? undefined)}`}
                  </Text>
                  <Button
                    size="compact-xs"
                    variant="subtle"
                    onClick={() =>
                      void navigate({ to: '/machines/$machineId', params: { machineId: entry.id } })
                    }
                  >
                    Open
                  </Button>
                </Group>
              ))}
            </Stack>
          </Card>
        ) : null}

        {updates.data && updates.data.count > 0 ? (
          <Card withBorder radius="md" padding="md">
            <Group justify="space-between" wrap="nowrap">
              <div>
                <Text fw={600}>
                  {updates.data.count} update{updates.data.count === 1 ? '' : 's'} available
                </Text>
                <Text size="sm" c="dimmed">
                  {updates.data.images
                    .slice(0, 3)
                    .map((image) => image.image)
                    .join(', ')}
                  {updates.data.count > 3 ? ' and more' : ''}
                </Text>
              </div>
              <Button component={Link} to="/apps" variant="light" size="compact-sm">
                See them
              </Button>
            </Group>
          </Card>
        ) : null}

        <Card withBorder radius="md" padding="md">
          <Group justify="space-between" mb="xs">
            <Text fw={600}>Recent activity</Text>
            {activity.data && activity.data.events.length > 0 ? (
              <Badge variant="light" color="gray">
                last {activity.data.events.length}
              </Badge>
            ) : null}
          </Group>
          {activity.isLoading ? (
            <Loader role="status" size="sm" aria-label="Loading activity" />
          ) : activity.data && activity.data.events.length > 0 ? (
            <Stack gap={6}>
              {activity.data.events.map((event) => (
                <Group key={event.id} justify="space-between" wrap="nowrap" gap="sm">
                  <Text size="sm" lineClamp={1}>
                    {actionText(event.action)}
                    {event.target ? ` · ${event.target}` : ''}
                  </Text>
                  <Text size="xs" c="dimmed" style={{ whiteSpace: 'nowrap' }}>
                    {formatWhen(event.ts)}
                  </Text>
                </Group>
              ))}
            </Stack>
          ) : (
            <Text size="sm" c="dimmed">
              Nothing has happened yet.
            </Text>
          )}
        </Card>
      </Stack>
    </Shell>
  );
}

/** Audit actions are internal names; the feed says what a person did. */
const ACTION_WORDS: Record<string, string> = {
  'app.start': 'Started an app',
  'app.stop': 'Stopped an app',
  'app.restart': 'Restarted an app',
  'app.pause': 'Paused an app',
  'app.unpause': 'Unpaused an app',
  'app.remove': 'Removed an app',
  'app.vanished': 'An app disappeared',
  'app.recreated': 'An app was recreated',
  'stack.create': 'Created a stack',
  'stack.deploy': 'Deployed a stack',
  'stack.up': 'Started a stack',
  'stack.down': 'Stopped a stack',
  'stack.restart': 'Restarted a stack',
  'stack.update': 'Updated a stack',
  'stack.pull': 'Pulled a stack’s images',
  'stack.remove': 'Deleted a stack',
  'stack.adopt': 'Adopted a stack',
  'game.create': 'Created a game server',
  'game.start': 'Started a game server',
  'game.stop': 'Stopped a game server',
  'game.restart': 'Restarted a game server',
  'game.remove': 'Deleted a game server',
  'game.command': 'Sent a game command',
  'game.backup': 'Backed up a game',
  'game.restore': 'Restored a game backup',
  'game.limits': 'Changed game limits',
  'monitor.create': 'Added a monitor',
  'monitor.update': 'Changed a monitor',
  'monitor.remove': 'Deleted a monitor',
  'alert-rule.create': 'Added an alert rule',
  'alert-rule.update': 'Changed an alert rule',
  'alert-rule.remove': 'Deleted an alert rule',
  'notification.create': 'Added a notification channel',
  'notification.update': 'Changed a notification channel',
  'notification.remove': 'Deleted a notification channel',
  'notification.sent': 'Sent a notification',
  'notification.failed': 'A notification failed',
  'notification.test': 'Tested a notification channel',
  'host.pair': 'Added a machine',
  'host.pairing': 'Made a pairing token',
  'host.update': 'Changed a machine',
  'host.remove': 'Removed a machine',
  'file.refused': 'Refused a path outside a data folder',
};

function actionText(action: string): string {
  return ACTION_WORDS[action] ?? action.replaceAll('.', ' ');
}
