import {
  Alert,
  Badge,
  Button,
  Group,
  Loader,
  SegmentedControl,
  Stack,
  Table,
  Text,
  TextInput,
  Tooltip,
  VisuallyHidden,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useMemo, useState } from 'react';

import type { AppSummary } from '@hearth/shared';

import {
  useAppAction,
  useApps,
  useMe,
  useSetupStatus,
  useUpdateApp,
  useUpdates,
} from '../api/queries';
import { Shell } from '../components/Shell';
import { useSelectedHost } from '../host-context';
import { TableSkeleton } from '../components/TableSkeleton';
import { useAdvanced } from '../advanced';
import { StatusDot } from '../components/StatusDot';
import { appStatus } from '../components/app-status';
import { formatBytes, formatPercent } from '../format';

type Filter = 'all' | 'running' | 'stopped';

export function Apps() {
  const navigate = useNavigate();
  const setup = useSetupStatus();
  const me = useMe();
  const { selected: host } = useSelectedHost();
  const apps = useApps(host?.id ?? null, true);
  const action = useAppAction();
  const [filter, setFilter] = useState<Filter>('all');
  const [search, setSearch] = useState('');

  useEffect(() => {
    if (setup.data?.needsAdmin) {
      void navigate({ to: '/setup' });
      return;
    }
    if (me.isError) void navigate({ to: '/login' });
  }, [setup.data?.needsAdmin, me.isError, navigate]);

  const canOperate = me.data?.permissions.canOperate ?? false;
  const { advanced } = useAdvanced();
  const updates = useUpdates();
  const updateApp = useUpdateApp();
  const updateByService = new Map(
    (updates.data?.all ?? [])
      .filter((check) => check.updateAvailable)
      .map((check) => [`${check.stackId}:${check.service}`, check]),
  );
  async function runUpdate(app: AppSummary): Promise<void> {
    try {
      await updateApp.mutateAsync(app.id);
      notifications.show({
        color: 'blue',
        title: 'Updating',
        message: `${app.displayName ?? app.name} is being recreated with the newest image.`,
      });
    } catch (error) {
      notifications.show({
        color: 'red',
        title: 'That update did not start',
        message: error instanceof Error ? error.message : 'Hearth could not update that app.',
      });
    }
  }
  const visible = useMemo(
    () => filterApps(apps.data ?? [], filter, search),
    [apps.data, filter, search],
  );

  async function run(app: AppSummary, verb: string): Promise<void> {
    try {
      await action.mutateAsync({ appId: app.id, action: verb });
    } catch (error) {
      notifications.show({
        color: 'red',
        title: 'That did not happen',
        message: error instanceof Error ? error.message : 'Hearth could not reach that app.',
      });
    }
  }

  if (setup.isLoading || me.isLoading) {
    return (
      <Shell>
        <Group justify="center" py="xl">
          <Loader role="status" aria-label="Loading apps" />
        </Group>
      </Shell>
    );
  }

  return (
    <Shell>
      <Stack gap="md">
        <Group justify="space-between">
          <div>
            <h1 className="hearth-page-title">Apps</h1>
            <div className="hearth-page-lede">Every container on this machine, grouped by the stack that made it.</div>
          </div>
          <Group gap="sm">
            <TextInput
              placeholder="Search by name or version"
              value={search}
              onChange={(event) => setSearch(event.currentTarget.value)}
              aria-label="Search apps"
            />
            <SegmentedControl
              value={filter}
              onChange={(value) => setFilter(value as Filter)}
              data={[
                { label: 'All', value: 'all' },
                { label: 'Running', value: 'running' },
                { label: 'Stopped', value: 'stopped' },
              ]}
            />
          </Group>
        </Group>

        {apps.isError ? (
          <Alert color="red" title="The app list could not load">
            {apps.error instanceof Error
              ? apps.error.message
              : 'Reload the page. If it keeps happening, check that Docker is running on this machine.'}
          </Alert>
        ) : null}

        {apps.isLoading ? (
          <TableSkeleton rows={6} columns={6} />
        ) : (
          <Table.ScrollContainer minWidth={760}>
            <Table highlightOnHover verticalSpacing="sm">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Status</Table.Th>
                  <Table.Th>App</Table.Th>
                  {advanced ? <Table.Th>Version</Table.Th> : null}
                  <Table.Th>CPU</Table.Th>
                  <Table.Th>Memory</Table.Th>
                  <Table.Th>Addresses</Table.Th>
                  <Table.Th>
                    <VisuallyHidden>Actions</VisuallyHidden>
                  </Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {visible.map((app, index) => {
                  const status = appStatus(app);
                  const showGroup =
                    app.stackName !== null && app.stackName !== visible[index - 1]?.stackName;
                  return (
                    <AppRows
                      key={app.id}
                      app={app}
                      status={status}
                      group={showGroup ? app.stackName : null}
                      advanced={advanced}
                      canOperate={canOperate}
                      busy={action.isPending && action.variables?.appId === app.id}
                      onAction={run}
                      updateAvailable={
                        app.stackId !== null && app.composeService !== null
                          ? updateByService.has(`${app.stackId}:${app.composeService}`)
                          : false
                      }
                      onUpdate={() => void runUpdate(app)}
                    />
                  );
                })}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        )}

        {!apps.isLoading && !apps.isError && visible.length === 0 ? (
          <Text c="dimmed" size="sm">
            {search || filter !== 'all'
              ? 'No apps match that view.'
              : 'No apps yet. Containers on this machine appear here.'}
          </Text>
        ) : null}
      </Stack>
    </Shell>
  );
}

function AppRows({
  app,
  status,
  group,
  canOperate,
  advanced,
  busy,
  onAction,
  updateAvailable,
  onUpdate,
}: {
  app: AppSummary;
  status: ReturnType<typeof appStatus>;
  group: string | null;
  canOperate: boolean;
  advanced: boolean;
  busy: boolean;
  onAction: (app: AppSummary, verb: string) => Promise<void>;
  updateAvailable: boolean;
  onUpdate: () => void;
}) {
  const navigate = useNavigate();
  return (
    <>
      {group ? (
        <Table.Tr>
          <Table.Td
            colSpan={advanced ? 7 : 6}
            style={{ background: 'var(--mantine-color-default-hover)' }}
          >
            <Group gap="xs">
              <Text size="sm" fw={600}>
                {group}
              </Text>
              <Badge size="xs" variant="light">
                Stack
              </Badge>
            </Group>
          </Table.Td>
        </Table.Tr>
      ) : null}
      <Table.Tr>
        <Table.Td>
          <StatusDot state={status.state} label={status.label} />
        </Table.Td>
        <Table.Td>
          <Link to="/apps/$appId" params={{ appId: app.id }} style={{ textDecoration: 'none' }}>
            <Text size="sm" fw={500}>
              {app.displayName ?? app.name}
            </Text>
          </Link>
          {updateAvailable ? (
            <Badge size="xs" variant="light" color="blue" ml={6}>
              Update
            </Badge>
          ) : null}
        </Table.Td>
        <Table.Td>
          {advanced ? (
            <Text size="sm" c="dimmed">
              {app.image}
            </Text>
          ) : null}
        </Table.Td>
        <Table.Td>
          <Text size="sm">{app.stats ? formatPercent(app.stats.cpuPct) : '—'}</Text>
        </Table.Td>
        <Table.Td>
          <Text size="sm">
            {app.stats ? formatBytes(app.stats.memUsed) : '—'}
            {app.stats?.memLimit ? ` of ${formatBytes(app.stats.memLimit)}` : ''}
          </Text>
        </Table.Td>
        <Table.Td>
          <Text size="sm" c="dimmed">
            {addressText(app)}
          </Text>
        </Table.Td>
        <Table.Td>
          <Group gap={4} justify="flex-end" wrap="nowrap">
            {canOperate && updateAvailable ? (
              <Tooltip label="A newer image is on the registry">
                <Button size="compact-xs" variant="light" onClick={onUpdate}>
                  Update
                </Button>
              </Tooltip>
            ) : null}
            {canOperate && app.state !== 'running' && app.state !== 'paused' ? (
              <Button size="compact-xs" onClick={() => void onAction(app, 'start')} loading={busy}>
                Start
              </Button>
            ) : null}
            {canOperate && app.state === 'paused' ? (
              <Button
                size="compact-xs"
                onClick={() => void onAction(app, 'unpause')}
                loading={busy}
              >
                Unpause
              </Button>
            ) : null}
            {canOperate && (app.state === 'running' || app.state === 'paused') ? (
              <Button
                size="compact-xs"
                variant="default"
                onClick={() => void onAction(app, 'stop')}
                loading={busy}
              >
                Stop
              </Button>
            ) : null}
            {canOperate && app.state === 'running' ? (
              <Button
                size="compact-xs"
                variant="default"
                onClick={() => void onAction(app, 'pause')}
                loading={busy}
              >
                Pause
              </Button>
            ) : null}
            {canOperate && app.state === 'running' ? (
              <Button
                size="compact-xs"
                variant="default"
                onClick={() => void onAction(app, 'restart')}
                loading={busy}
              >
                Restart
              </Button>
            ) : null}
            <Button
              size="compact-xs"
              variant="subtle"
              onClick={() => void navigate({ to: '/apps/$appId', params: { appId: app.id } })}
            >
              Logs
            </Button>
          </Group>
        </Table.Td>
      </Table.Tr>
    </>
  );
}

function addressText(app: AppSummary): string {
  if (app.ports.length === 0) return '—';
  return app.ports
    .map((port) =>
      port.publicPort === null ? `${port.privatePort}/${port.type}` : `port ${port.publicPort}`,
    )
    .join(', ');
}

function filterApps(apps: AppSummary[], filter: Filter, search: string): AppSummary[] {
  const needle = search.trim().toLowerCase();
  return apps
    .filter((app) => {
      if (filter === 'running' && app.state !== 'running') return false;
      if (filter === 'stopped' && app.state === 'running') return false;
      if (!needle) return true;
      return app.name.toLowerCase().includes(needle) || app.image.toLowerCase().includes(needle);
    })
    .sort(
      (a, b) =>
        (a.stackName ?? '').localeCompare(b.stackName ?? '') || a.name.localeCompare(b.name),
    );
}
