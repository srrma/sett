import {
  Alert,
  Badge,
  Button,
  Grid,
  Group,
  Loader,
  SimpleGrid,
  Stack,
  Text,
} from '@mantine/core';
import {
  IconActivity,
  IconArrowUpRight,
  IconBox,
  IconDeviceGamepad2,
  IconDownload,
  IconServer2,
  IconTriangle,
} from '@tabler/icons-react';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import type { MetricSample } from '@hearth/shared';

import {
  useActiveAlerts,
  useApps,
  useEvents,
  useGames,
  useHostNow,
  useMe,
  useMonitors,
  useSetupStatus,
  useUpdates,
} from '../api/queries';
import { GettingStarted } from '../components/GettingStarted';
import { MetricCard } from '../components/MetricCard';
import { PageHeader } from '../components/PageHeader';
import { Shell } from '../components/Shell';
import { Stat } from '../components/Stat';
import { StatusDot } from '../components/StatusDot';
import { UsageBar, diskDetail } from '../components/UsageBar';
import { formatPercent, formatRate, formatUptime, formatWhen, temperatureText } from '../format';
import { useSelectedHost } from '../host-context';
import { useEventBus } from '../hooks/useEventBus';

function greeting(hour: number): string {
  if (hour < 5) return 'Still up';
  if (hour < 12) return 'Good morning';
  if (hour < 18) return 'Good afternoon';
  return 'Good evening';
}

function dotState(status: string | undefined): 'online' | 'degraded' | 'offline' | 'unknown' {
  if (status === 'online') return 'online';
  if (status === 'degraded') return 'degraded';
  if (status === 'offline') return 'offline';
  return 'unknown';
}

export function Home() {
  const navigate = useNavigate();
  const setup = useSetupStatus();
  const me = useMe();
  const { hosts } = useSelectedHost();
  const localHost = hosts.find((entry) => entry.kind === 'local') ?? hosts[0] ?? null;
  const now = useHostNow(localHost?.id ?? null);
  const apps = useApps(localHost?.id ?? null, true);
  const games = useGames(localHost?.id ?? null);
  const monitors = useMonitors();
  const alerts = useActiveAlerts();
  const updates = useUpdates();
  const activity = useEvents(8);
  const [live, setLive] = useState<{ hostId: string; sample: MetricSample } | null>(null);
  const [cpuSeries, setCpuSeries] = useState<number[]>([]);
  const busState = useEventBus({
    enabled: localHost !== null,
    topics: ['hostmetrics'],
    onEvent: (event) => {
      if (event.type === 'host.metrics' && localHost && event.hostId === localHost.id) {
        setLive({ hostId: localHost.id, sample: event.sample });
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

  const liveSample = live && live.hostId === localHost?.id ? live : null;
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

  const onlineMachines = hosts.filter((host) => host.status === 'online').length;
  const runningApps = apps.data?.filter((app) => app.state === 'running').length ?? null;
  const totalApps = apps.data?.length ?? null;
  const downMonitors = monitors.data?.filter((monitor) => monitor.status === 'down').length ?? 0;
  const alertCount = alerts.data?.length ?? 0;
  const updateCount = updates.data?.count ?? 0;
  const unavailable = sample?.unavailable ?? [];

  return (
    <Shell>
      <PageHeader
        eyebrow="Overview"
        title={greeting(new Date().getHours())}
        lede={
          hosts.length > 0
            ? `${onlineMachines} of ${hosts.length} ${hosts.length === 1 ? 'machine' : 'machines'} online`
            : 'Waiting for the first reading'
        }
        actions={
          <>
            <Button variant="default" size="compact-sm" component={Link} to="/machines">
              Machines
            </Button>
            <Button size="compact-sm" leftSection={<IconArrowUpRight size={14} />} component={Link} to="/apps">
              Apps
            </Button>
          </>
        }
      />

      <Stack gap="md">
        {hosts.length === 0 || localHost === null ? (
          <Alert color="yellow" title="Hearth is starting">
            The first reading from this machine appears within a few seconds.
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

        <SimpleGrid cols={{ base: 2, sm: 3, lg: 5 }} spacing="sm">
          <Stat
            label="Machines"
            value={`${onlineMachines}/${hosts.length}`}
            note="online"
            icon={<IconServer2 size={14} />}
            tone={onlineMachines === hosts.length && hosts.length > 0 ? 'ok' : 'warn'}
            onClick={() => void navigate({ to: '/machines' })}
          />
          <Stat
            label="Apps"
            value={runningApps === null ? '–' : runningApps}
            note={totalApps === null ? 'loading' : `${totalApps} known, running`}
            icon={<IconBox size={14} />}
            onClick={() => void navigate({ to: '/apps' })}
          />
          <Stat
            label="Game servers"
            value={games.data?.length ?? '–'}
            note="on this machine"
            icon={<IconDeviceGamepad2 size={14} />}
            onClick={() => void navigate({ to: '/games' })}
          />
          <Stat
            label="Monitors down"
            value={downMonitors}
            note={monitors.data ? `${monitors.data.length} monitors` : 'loading'}
            icon={<IconActivity size={14} />}
            tone={downMonitors > 0 ? 'bad' : 'ok'}
            onClick={() => void navigate({ to: '/monitors' })}
          />
          <Stat
            label="Updates"
            value={updateCount}
            note="images available"
            icon={<IconDownload size={14} />}
            tone={updateCount > 0 ? 'warn' : 'idle'}
            onClick={() => void navigate({ to: '/apps' })}
          />
        </SimpleGrid>

        <Grid gutter="md">
          <Grid.Col span={{ base: 12, lg: 7 }}>
            <Stack gap="md">
              <div className="hearth-card">
                <div className="hearth-card-head">
                  <Group gap="xs">
                    <StatusDot state={dotState(localHost?.status)} />
                    <span className="hearth-card-title">{localHost?.name ?? 'This machine'}</span>
                  </Group>
                  <Text size="xs" c="dimmed">
                    {stale
                      ? `Last reading ${formatWhen(lastSeenAt ?? undefined)}`
                      : `Uptime ${formatUptime(sample?.uptimeSec)}`}
                  </Text>
                </div>
                <div style={{ padding: 16 }}>
                  {stale && sample === null ? (
                    <Text size="sm" c="dimmed">
                      Waiting for the first reading.
                    </Text>
                  ) : (
                    <Stack gap="md">
                      <SimpleGrid cols={{ base: 1, xs: 3 }}>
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
                      <SimpleGrid cols={{ base: 1, sm: 2 }}>
                        <Stack gap="xs">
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
                      </SimpleGrid>
                    </Stack>
                  )}
                </div>
              </div>

              <div className="hearth-card">
                <div className="hearth-card-head">
                  <span className="hearth-card-title">Machines</span>
                  <Button variant="subtle" size="compact-xs" component={Link} to="/machines">
                    Manage
                  </Button>
                </div>
                {hosts.length === 0 ? (
                  <div className="hearth-empty">No machines yet.</div>
                ) : (
                  hosts.map((host) => (
                    <Link
                      key={host.id}
                      to="/machines/$machineId"
                      params={{ machineId: host.id }}
                      className="hearth-row"
                      style={{ textDecoration: 'none', color: 'inherit' }}
                    >
                      <span className="hearth-dot" data-state={dotState(host.status)} />
                      <span className="hearth-row-main">
                        <span className="hearth-row-title">{host.name}</span>
                        <span className="hearth-row-sub">
                          {host.kind === 'agent' ? 'Remote machine' : 'This machine'} ·{' '}
                          {host.metrics
                            ? `CPU ${formatPercent(host.metrics.cpuPct)} · Memory ${formatPercent(host.metrics.memPct)}`
                            : `Last seen ${formatWhen(host.lastSeenAt ?? undefined)}`}
                        </span>
                      </span>
                      <Badge variant="light" color={host.status === 'online' ? 'green' : host.status === 'offline' ? 'red' : 'yellow'}>
                        {host.status}
                      </Badge>
                    </Link>
                  ))
                )}
              </div>

              <GettingStarted />
            </Stack>
          </Grid.Col>

          <Grid.Col span={{ base: 12, lg: 5 }}>
            <Stack gap="md">
              <div className="hearth-card">
                <div className="hearth-card-head">
                  <span className="hearth-card-title">Needs attention</span>
                  {alertCount > 0 ? (
                    <Badge variant="light" color="red">
                      {alertCount} firing
                    </Badge>
                  ) : (
                    <Badge variant="light" color="green">
                      clear
                    </Badge>
                  )}
                </div>
                {alertCount === 0 && downMonitors === 0 && updateCount === 0 ? (
                  <div className="hearth-empty">
                    <div className="hearth-empty-title">Nothing needs you</div>
                    Every machine and check is answering.
                  </div>
                ) : (
                  <>
                    {(alerts.data ?? []).slice(0, 4).map((alert) => (
                      <div key={`${alert.ruleId}:${alert.hostId}`} className="hearth-row">
                        <span className="hearth-dot" data-state={alert.status === 'firing' ? 'down' : 'pending'} />
                        <span className="hearth-row-main">
                          <span className="hearth-row-title">
                            {alert.metric.replace('_pct', '').replace('_', ' ')} on{' '}
                            {hosts.find((host) => host.id === alert.hostId)?.name ?? alert.hostId}
                          </span>
                          <span className="hearth-row-sub">
                            {alert.value === null ? 'no reading' : `${Math.round(alert.value * 10) / 10}`} (limit{' '}
                            {alert.threshold}) · since {formatWhen(alert.since)}
                          </span>
                        </span>
                        <Badge variant="light" color={alert.level === 'critical' ? 'red' : 'yellow'}>
                          {alert.level}
                        </Badge>
                      </div>
                    ))}
                    {downMonitors > 0 ? (
                      <div className="hearth-row">
                        <span className="hearth-dot" data-state="down" />
                        <span className="hearth-row-main">
                          <span className="hearth-row-title">{downMonitors} monitor{downMonitors === 1 ? '' : 's'} down</span>
                          <span className="hearth-row-sub">
                            {(monitors.data ?? []).filter((monitor) => monitor.status === 'down').slice(0, 3).map((monitor) => monitor.name).join(', ')}
                          </span>
                        </span>
                        <Button variant="subtle" size="compact-xs" component={Link} to="/monitors">
                          Open
                        </Button>
                      </div>
                    ) : null}
                    {updateCount > 0 ? (
                      <div className="hearth-row">
                        <span className="hearth-dot" data-state="pending" />
                        <span className="hearth-row-main">
                          <span className="hearth-row-title">
                            {updateCount} image update{updateCount === 1 ? '' : 's'} available
                          </span>
                          <span className="hearth-row-sub">
                            {(updates.data?.images ?? []).slice(0, 3).map((image) => image.image).join(', ')}
                          </span>
                        </span>
                        <Button variant="subtle" size="compact-xs" component={Link} to="/apps">
                          See
                        </Button>
                      </div>
                    ) : null}
                  </>
                )}
              </div>

              <div className="hearth-card">
                <div className="hearth-card-head">
                  <span className="hearth-card-title">Recent activity</span>
                  {activity.data && activity.data.events.length > 0 ? (
                    <Badge variant="light" color="gray">
                      last {activity.data.events.length}
                    </Badge>
                  ) : null}
                </div>
                {activity.isLoading ? (
                  <div className="hearth-empty">
                    <Loader role="status" size="sm" aria-label="Loading activity" />
                  </div>
                ) : activity.data && activity.data.events.length > 0 ? (
                  activity.data.events.map((event) => (
                    <div key={event.id} className="hearth-row">
                      <span className="hearth-dot" data-state="unknown" style={{ opacity: 0.5 }} />
                      <span className="hearth-row-main">
                        <span className="hearth-row-title">
                          {actionText(event.action)}
                          {event.target ? ` · ${event.target}` : ''}
                        </span>
                        <span className="hearth-row-sub">{formatWhen(event.ts)}</span>
                      </span>
                    </div>
                  ))
                ) : (
                  <div className="hearth-empty">Nothing has happened yet.</div>
                )}
              </div>

              {updates.data && updates.data.count > 0 ? (
                <div className="hearth-card" style={{ padding: 16 }}>
                  <Group justify="space-between" wrap="nowrap">
                    <div>
                      <Text fw={600} size="sm">
                        Updates are waiting
                      </Text>
                      <Text size="xs" c="dimmed">
                        Pull the newest image from each app's page.
                      </Text>
                    </div>
                    <Button variant="light" size="compact-sm" component={Link} to="/apps">
                      Review
                    </Button>
                  </Group>
                </div>
              ) : null}

              {alertCount > 0 ? (
                <Alert color="red" icon={<IconTriangle size={16} />} title="Alerts are firing">
                  Open a machine to see which reading crossed its rule.
                </Alert>
              ) : null}
            </Stack>
          </Grid.Col>
        </Grid>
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
