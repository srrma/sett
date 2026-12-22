import { Alert, Grid, Group, Loader, SimpleGrid, Stack, Text } from '@mantine/core';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import type { MetricSample } from '@sett/shared';

import {
  useActiveAlerts,
  useApps,
  useEvents,
  useGames,
  useHostNow,
  useHostSeries,
  useMe,
  useMonitors,
  useSetupStatus,
  useUpdates,
} from '../api/queries';
import { GettingStarted } from '../components/GettingStarted';
import { PageHeader } from '../components/PageHeader';
import { Shell } from '../components/Shell';
import { StatusDot } from '../components/StatusDot';
import { TimeChart } from '../components/TimeChart';
import { UsageBar } from '../components/UsageBar';
import { formatPercent, formatRate, formatUptime, formatWhen, temperatureText } from '../format';
import { useSelectedHost } from '../host-context';
import { useEventBus } from '../hooks/useEventBus';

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
  const series = useHostSeries(localHost?.id ?? null, '1h');
  const apps = useApps(localHost?.id ?? null, true);
  const games = useGames(localHost?.id ?? null);
  const monitors = useMonitors();
  const alerts = useActiveAlerts();
  const updates = useUpdates();
  const activity = useEvents(6);
  const [live, setLive] = useState<{ hostId: string; sample: MetricSample } | null>(null);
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

  if (setup.isLoading || me.isLoading) {
    return (
      <Shell>
        <Group justify="center" py="xl">
          <Loader role="status" aria-label="Loading Sett" />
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
  // The fullest filesystem first: that is the number a person acts on. The
  // rest stay one disclosure away instead of filling the page.
  const disks = [...(sample?.disk ?? [])].sort((a, b) => b.pct - a.pct);
  const fullest = disks[0] ?? null;

  const points = series.data?.points ?? [];
  const chartSeries = [
    {
      label: 'CPU',
      color: 'var(--sett-accent)',
      points: points.map((point) => ({ ts: point.ts, value: point.cpuPct })),
    },
    {
      label: 'Memory',
      color: 'var(--mantine-color-blue-5)',
      points: points.map((point) => ({ ts: point.ts, value: point.memPct })),
    },
  ];
  const chartStart = points[0]?.ts ?? Date.now() - 3_600_000;
  const chartEnd = points[points.length - 1]?.ts ?? Date.now();

  return (
    <Shell>
      <PageHeader
        title="Overview"
        lede={
          hosts.length > 0
            ? `${onlineMachines} of ${hosts.length} ${hosts.length === 1 ? 'machine' : 'machines'} online`
            : undefined
        }
      />

      <Stack gap="sm">
        {hosts.length === 0 || localHost === null ? (
          <Alert color="yellow" title="Sett is starting">
            The first reading from this machine appears within a few seconds.
          </Alert>
        ) : null}
        {now.isError && !sample ? (
          <Alert color="yellow" title="The numbers stopped coming in">
            Sett could not read this machine just now. Reload the page to try again.
          </Alert>
        ) : null}
        {busState === 'disconnected' ? (
          <Alert color="yellow" title="Live updates paused">
            The connection dropped; the page reconnects by itself.
          </Alert>
        ) : null}

        <div className="sett-strip">
          <Link to="/machines" className="sett-strip-item">
            <span className="sett-strip-label">Machines online</span>
            <span
              className="sett-strip-value"
              data-tone={onlineMachines === hosts.length && hosts.length > 0 ? 'ok' : 'warn'}
            >
              {onlineMachines}/{hosts.length}
            </span>
          </Link>
          <Link to="/apps" className="sett-strip-item">
            <span className="sett-strip-label">Apps running</span>
            <span className="sett-strip-value">
              {runningApps === null ? '–' : runningApps}
              {totalApps !== null ? <span style={{ opacity: 0.55 }}>/{totalApps}</span> : null}
            </span>
          </Link>
          <Link to="/games" className="sett-strip-item">
            <span className="sett-strip-label">Game servers</span>
            <span className="sett-strip-value">{games.data?.length ?? '–'}</span>
          </Link>
          <Link to="/monitors" className="sett-strip-item">
            <span className="sett-strip-label">Monitors down</span>
            <span className="sett-strip-value" data-tone={downMonitors > 0 ? 'bad' : 'ok'}>
              {downMonitors}
            </span>
          </Link>
          <Link to="/apps" className="sett-strip-item">
            <span className="sett-strip-label">Image updates</span>
            <span className="sett-strip-value" data-tone={updateCount > 0 ? 'warn' : undefined}>
              {updateCount}
            </span>
          </Link>
        </div>

        <Grid gutter="sm">
          <Grid.Col span={{ base: 12, lg: 8 }}>
            <Stack gap="sm">
              <div className="sett-card">
                <div className="sett-card-head">
                  <Group gap="xs">
                    <StatusDot state={dotState(localHost?.status)} />
                    <span className="sett-card-title">{localHost?.name ?? 'This machine'}</span>
                  </Group>
                  <Text size="xs" c="dimmed">
                    {stale
                      ? `Last reading ${formatWhen(lastSeenAt ?? undefined)}`
                      : `Uptime ${formatUptime(sample?.uptimeSec)}`}
                  </Text>
                </div>
                <div style={{ padding: 14 }}>
                  {points.length < 2 ? (
                    <Text size="sm" c="dimmed">
                      {stale && sample === null
                        ? 'Waiting for the first reading.'
                        : 'History builds as readings arrive; the last hour is charted here.'}
                    </Text>
                  ) : (
                    <TimeChart
                      series={chartSeries}
                      start={chartStart}
                      end={chartEnd}
                      height={150}
                      unit="%"
                      yMax={100}
                    />
                  )}

                  <SimpleGrid cols={{ base: 1, xs: 2 }} mt="sm" spacing="md">
                    <UsageBar
                      label="Memory"
                      used={sample?.mem.used ?? null}
                      total={sample?.mem.total ?? null}
                    />
                    {sample?.swap === null ? (
                      <div>
                        <div className="sett-fact-label">Swap</div>
                        <div className="sett-fact-sub">None configured on this machine</div>
                      </div>
                    ) : (
                      <UsageBar
                        label="Swap"
                        used={sample?.swap?.used ?? null}
                        total={sample?.swap?.total ?? null}
                      />
                    )}
                  </SimpleGrid>

                  <div style={{ marginTop: 12 }}>
                    {fullest === null ? (
                      <Text size="sm" c="dimmed">
                        No fixed disks are reported on this machine.
                      </Text>
                    ) : (
                      <>
                        <UsageBar
                          label="Storage"
                          used={fullest.used}
                          total={fullest.total}
                          detail={`${fullest.mount} · fullest of ${disks.length} ${disks.length === 1 ? 'filesystem' : 'filesystems'}`}
                        />
                        {disks.length > 1 ? (
                          <details style={{ marginTop: 6 }}>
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
                      </>
                    )}
                  </div>

                  <div className="sett-facts" style={{ marginTop: 14 }}>
                    <div>
                      <div className="sett-fact-label">CPU now</div>
                      <div className="sett-fact-value">{formatPercent(sample?.cpu.pct)}</div>
                      <div className="sett-fact-sub">
                        {sample?.cpu.cores ? `${sample.cpu.cores} cores` : 'no reading'}
                        {sample?.cpu.load1 !== undefined
                          ? ` · load ${sample.cpu.load1.toFixed(2)}`
                          : ''}
                      </div>
                    </div>
                    <div>
                      <div className="sett-fact-label">Network</div>
                      <div className="sett-fact-value">↓ {formatRate(sample?.net.rxBps)}</div>
                      <div className="sett-fact-sub">↑ {formatRate(sample?.net.txBps)}</div>
                    </div>
                    <div>
                      <div className="sett-fact-label">Temperature</div>
                      <div className="sett-fact-value">{temperatureText(sample?.tempC)}</div>
                      <div className="sett-fact-sub">
                        {unavailable.includes('tempC') ? 'not reported' : 'hottest sensor'}
                      </div>
                    </div>
                    <div>
                      <div className="sett-fact-label">Swap used</div>
                      <div className="sett-fact-value">
                        {sample?.swap ? formatPercent(sample.swap.pct) : '–'}
                      </div>
                      <div className="sett-fact-sub">
                        {sample?.swap ? 'of configured swap' : 'none configured'}
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </Stack>
          </Grid.Col>

          <Grid.Col span={{ base: 12, lg: 4 }}>
            <Stack gap="sm">
              <div className="sett-card">
                <div className="sett-card-head">
                  <span className="sett-card-title">Needs attention</span>
                  {alertCount > 0 ? (
                    <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--sett-bad)' }}>
                      {alertCount} firing
                    </span>
                  ) : (
                    <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--sett-ok)' }}>
                      clear
                    </span>
                  )}
                </div>
                {alertCount === 0 && downMonitors === 0 && updateCount === 0 ? (
                  <div className="sett-empty">Every machine and check is answering.</div>
                ) : (
                  <>
                    {(alerts.data ?? []).slice(0, 3).map((alert) => (
                      <div key={`${alert.ruleId}:${alert.hostId}`} className="sett-row">
                        <span
                          className="sett-dot"
                          data-state={alert.status === 'firing' ? 'down' : 'pending'}
                        />
                        <span className="sett-row-main">
                          <span className="sett-row-title">
                            {alert.metric.replace('_pct', '').replace('_', ' ')} ·{' '}
                            {hosts.find((host) => host.id === alert.hostId)?.name ?? alert.hostId}
                          </span>
                          <span className="sett-row-sub">
                            {alert.value === null
                              ? 'no reading'
                              : `${Math.round(alert.value * 10) / 10}`}{' '}
                            (limit {alert.threshold})
                          </span>
                        </span>
                      </div>
                    ))}
                    {downMonitors > 0 ? (
                      <Link
                        to="/monitors"
                        className="sett-row"
                        style={{ textDecoration: 'none', color: 'inherit' }}
                      >
                        <span className="sett-dot" data-state="down" />
                        <span className="sett-row-main">
                          <span className="sett-row-title">
                            {downMonitors} monitor{downMonitors === 1 ? '' : 's'} down
                          </span>
                          <span className="sett-row-sub">
                            {(monitors.data ?? [])
                              .filter((monitor) => monitor.status === 'down')
                              .slice(0, 3)
                              .map((monitor) => monitor.name)
                              .join(', ')}
                          </span>
                        </span>
                      </Link>
                    ) : null}
                    {updateCount > 0 ? (
                      <Link
                        to="/apps"
                        className="sett-row"
                        style={{ textDecoration: 'none', color: 'inherit' }}
                      >
                        <span className="sett-dot" data-state="pending" />
                        <span className="sett-row-main">
                          <span className="sett-row-title">
                            {updateCount} image update{updateCount === 1 ? '' : 's'}
                          </span>
                          <span className="sett-row-sub">
                            {(updates.data?.images ?? [])
                              .slice(0, 2)
                              .map((image) => image.image)
                              .join(', ')}
                          </span>
                        </span>
                      </Link>
                    ) : null}
                  </>
                )}
              </div>

              <div className="sett-card">
                <div className="sett-card-head">
                  <span className="sett-card-title">Recent activity</span>
                  <Link to="/machines" style={{ fontSize: 12.5, fontWeight: 600 }}>
                    All events
                  </Link>
                </div>
                {activity.isLoading ? (
                  <div className="sett-empty">
                    <Loader role="status" size="sm" aria-label="Loading activity" />
                  </div>
                ) : activity.data && activity.data.events.length > 0 ? (
                  activity.data.events.map((event) => (
                    <div key={event.id} className="sett-row">
                      <span className="sett-row-main">
                        <span className="sett-row-title">
                          {actionText(event.action)}
                          {event.target ? ` · ${event.target}` : ''}
                        </span>
                        <span className="sett-row-sub">{formatWhen(event.ts)}</span>
                      </span>
                    </div>
                  ))
                ) : (
                  <div className="sett-empty">Nothing has happened yet.</div>
                )}
              </div>
              <div className="sett-card">
                <div className="sett-card-head">
                  <span className="sett-card-title">Machines</span>
                  <Link to="/machines" style={{ fontSize: 12.5, fontWeight: 600 }}>
                    Manage
                  </Link>
                </div>
                {hosts.length === 0 ? (
                  <div className="sett-empty">No machines yet.</div>
                ) : (
                  hosts.map((host) => (
                    <Link
                      key={host.id}
                      to="/machines/$machineId"
                      params={{ machineId: host.id }}
                      className="sett-row"
                      style={{ textDecoration: 'none', color: 'inherit' }}
                    >
                      <span className="sett-dot" data-state={dotState(host.status)} />
                      <span className="sett-row-main">
                        <span className="sett-row-title">{host.name}</span>
                        <span className="sett-row-sub">
                          {host.kind === 'agent' ? 'Remote machine' : 'This machine'} ·{' '}
                          {host.metrics
                            ? `CPU ${formatPercent(host.metrics.cpuPct)} · Memory ${formatPercent(host.metrics.memPct)}`
                            : `Last seen ${formatWhen(host.lastSeenAt ?? undefined)}`}
                        </span>
                      </span>
                      <span style={{ fontSize: 12, color: 'var(--sett-ink-dim)' }}>
                        {host.status}
                      </span>
                    </Link>
                  ))
                )}
              </div>

              <GettingStarted />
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
