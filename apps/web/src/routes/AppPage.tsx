import {
  Alert,
  Badge,
  Button,
  Card,
  Group,
  Loader,
  Modal,
  SimpleGrid,
  Stack,
  Table,
  Tabs,
  Text,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { lazy, Suspense, useEffect, useState } from 'react';

import { ApiError } from '../api/client';
import {
  useApp,
  useAppAction,
  useHosts,
  useMe,
  useRemoveApp,
  useSetupStatus,
  useUpdateApp,
} from '../api/queries';
import { LogViewer } from '../components/LogViewer';
// xterm is large and only the Console tab needs it.
const Terminal = lazy(() =>
  import('../components/Terminal').then((module) => ({ default: module.Terminal })),
);
import { Shell } from '../components/Shell';
import { useAdvanced } from '../advanced';
import { StatusDot } from '../components/StatusDot';
import { appStatus } from '../components/app-status';
import { formatBytes, formatWhen } from '../format';

export function AppPage() {
  const { appId } = useParams({ from: '/apps/$appId' });
  const navigate = useNavigate();
  const setup = useSetupStatus();
  const me = useMe();
  const hosts = useHosts();
  const host = hosts.data?.[0] ?? null;
  const detail = useApp(appId);
  const action = useAppAction();
  const remove = useRemoveApp();
  const [confirmRemove, setConfirmRemove] = useState(false);

  useEffect(() => {
    if (setup.data?.needsAdmin) {
      void navigate({ to: '/setup' });
      return;
    }
    if (me.isError) void navigate({ to: '/login' });
  }, [setup.data?.needsAdmin, me.isError, navigate]);

  if (detail.isLoading) {
    return (
      <Shell>
        <Group justify="center" py="xl">
          <Loader role="status" aria-label="Loading app" />
        </Group>
      </Shell>
    );
  }

  if (detail.isError || !detail.data) {
    const gone = detail.error instanceof ApiError && detail.error.status === 404;
    return (
      <Shell>
        <Alert color="red" title={gone ? 'That app is not here' : 'The app could not load'}>
          {gone
            ? 'It may have been removed. Open the app list to see what is running now.'
            : detail.error instanceof Error
              ? detail.error.message
              : 'Hearth could not read that app. Try again.'}
        </Alert>
        <Button component={Link} to="/apps" variant="default" mt="md">
          Back to apps
        </Button>
      </Shell>
    );
  }

  const app = detail.data;
  const status = appStatus(app);
  const canOperate = me.data?.permissions.canOperate ?? false;
  const canAdmin = me.data?.permissions.canAdmin ?? false;
  const { advanced } = useAdvanced();
  const updateApp = useUpdateApp();

  async function updateImage(): Promise<void> {
    try {
      await updateApp.mutateAsync(app.id);
      notifications.show({
        color: 'blue',
        title: 'Updating',
        message: 'The app is recreated with the newest image. Watch its stack page for progress.',
      });
    } catch (error) {
      notifications.show({
        color: 'red',
        title: 'That update did not start',
        message: error instanceof Error ? error.message : 'Hearth could not update that app.',
      });
    }
  }

  async function run(verb: string): Promise<void> {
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

  async function deleteApp(): Promise<void> {
    try {
      await remove.mutateAsync({ appId: app.id, force: false });
      void navigate({ to: '/apps' });
    } catch (error) {
      notifications.show({
        color: 'red',
        title: 'The app was not removed',
        message: error instanceof Error ? error.message : 'Hearth could not remove that app.',
      });
    } finally {
      setConfirmRemove(false);
    }
  }

  return (
    <Shell>
      <Stack gap="md">
        <Button component={Link} to="/apps" variant="subtle" size="compact-sm" w="fit-content">
          ← All apps
        </Button>

        <Group justify="space-between" align="flex-start">
          <Stack gap={4}>
            <h1 className="hearth-page-title">{app.displayName ?? app.name}</h1>
            <Group gap="sm">
              <StatusDot state={status.state} label={status.label} />
              <Text size="sm" c="dimmed">
                {app.image}
              </Text>
              {app.stackId && app.stackName ? (
                <Link
                  to="/stacks/$stackId"
                  params={{ stackId: app.stackId }}
                  style={{ textDecoration: 'none' }}
                >
                  <Text size="sm" c="dimmed">
                    Part of {app.stackName}
                  </Text>
                </Link>
              ) : null}
            </Group>
          </Stack>
          {canOperate ? (
            <Group gap="xs">
              {app.state === 'running' ? (
                <Button
                  variant="default"
                  onClick={() => void run('stop')}
                  loading={action.isPending}
                >
                  Stop
                </Button>
              ) : app.state === 'paused' ? (
                <Button onClick={() => void run('unpause')} loading={action.isPending}>
                  Unpause
                </Button>
              ) : (
                <Button onClick={() => void run('start')} loading={action.isPending}>
                  Start
                </Button>
              )}
              {app.state !== 'paused' ? (
                <Button
                  variant="default"
                  onClick={() => void run('restart')}
                  loading={action.isPending}
                >
                  Restart
                </Button>
              ) : null}
              {app.stackId !== null && app.composeService !== null ? (
                <Button
                  variant="default"
                  onClick={() => void updateImage()}
                  loading={updateApp.isPending}
                >
                  Get the newest version
                </Button>
              ) : null}
              {canAdmin && app.stackManaged !== true ? (
                <Button color="red" variant="subtle" onClick={() => setConfirmRemove(true)}>
                  Remove
                </Button>
              ) : null}
              {canAdmin && app.stackManaged === true ? (
                <Text size="xs" c="dimmed">
                  Removed with its stack
                </Text>
              ) : null}
            </Group>
          ) : null}
        </Group>

        {(app.state === 'exited' || app.state === 'dead') && app.exitCode === 137 ? (
          <Alert color="red" title="It ran out of memory">
            The app was killed for using more memory than its limit (exit 137). Give it more memory
            in its stack file, or let it use less.
            {app.stackId ? (
              <Group gap="xs" mt="xs">
                <Button
                  size="compact-xs"
                  variant="default"
                  onClick={() =>
                    void navigate({ to: '/stacks/$stackId', params: { stackId: app.stackId! } })
                  }
                >
                  Open its stack
                </Button>
              </Group>
            ) : null}
          </Alert>
        ) : null}

        <Tabs defaultValue="overview">
          <Tabs.List>
            <Tabs.Tab value="overview">Overview</Tabs.Tab>
            <Tabs.Tab value="logs">Logs</Tabs.Tab>
            {canAdmin && advanced ? <Tabs.Tab value="console">Console</Tabs.Tab> : null}
          </Tabs.List>

          <Tabs.Panel value="overview" pt="md">
            <SimpleGrid cols={{ base: 1, sm: 2, lg: 3 }}>
              <Card withBorder radius="md" padding="md">
                <Text size="xs" c="dimmed">
                  Address
                </Text>
                <Text size="sm">
                  {app.ports.length === 0
                    ? 'No ports are published'
                    : app.ports
                        .map((port) =>
                          port.publicPort === null
                            ? `inside the machine only (${port.privatePort}/${port.type})`
                            : `port ${port.publicPort}`,
                        )
                        .join(', ')}
                </Text>
              </Card>
              <Card withBorder radius="md" padding="md">
                <Text size="xs" c="dimmed">
                  Memory limit
                </Text>
                <Text size="sm">
                  {app.limits.memory ? formatBytes(app.limits.memory) : 'No limit'}
                </Text>
              </Card>
              <Card withBorder radius="md" padding="md">
                <Text size="xs" c="dimmed">
                  Created
                </Text>
                <Text size="sm">{formatWhen(app.createdAt)}</Text>
              </Card>
            </SimpleGrid>

            <Card withBorder radius="md" padding="md" mt="md">
              <Text fw={600} mb="xs">
                Files it can see
              </Text>
              {app.mounts.length === 0 ? (
                <Text size="sm" c="dimmed">
                  This app keeps its files inside itself.
                </Text>
              ) : (
                <Table>
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>Kind</Table.Th>
                      <Table.Th>Where it is on the machine</Table.Th>
                      <Table.Th>Where the app sees it</Table.Th>
                      <Table.Th>Read only</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {app.mounts.map((mount) => (
                      <Table.Tr key={`${mount.source}:${mount.destination}`}>
                        <Table.Td>
                          {mount.type === 'volume' ? 'Stored by Docker' : 'Folder'}
                        </Table.Td>
                        <Table.Td>{mount.source}</Table.Td>
                        <Table.Td>{mount.destination}</Table.Td>
                        <Table.Td>{mount.readOnly ? 'Yes' : 'No'}</Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              )}
            </Card>

            {advanced ? (
              <Card withBorder radius="md" padding="md" mt="md">
                <Group gap="xs" mb="xs">
                  <Text fw={600}>Settings the app was given</Text>
                  <Badge size="xs" variant="light">
                    Secrets are hidden
                  </Badge>
                </Group>
                {app.env.length === 0 ? (
                  <Text size="sm" c="dimmed">
                    No settings were passed in.
                  </Text>
                ) : (
                  <Table>
                    <Table.Tbody>
                      {app.env.map((entry) => (
                        <Table.Tr key={entry.key}>
                          <Table.Td w="35%">
                            <Text size="sm" ff="monospace">
                              {entry.key}
                            </Text>
                          </Table.Td>
                          <Table.Td>
                            <Text
                              size="sm"
                              ff="monospace"
                              c={entry.redacted ? 'dimmed' : undefined}
                            >
                              {entry.value}
                            </Text>
                          </Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                )}
              </Card>
            ) : null}
          </Tabs.Panel>

          <Tabs.Panel value="logs" pt="md">
            {host ? (
              <LogViewer hostId={host.id} appId={app.id} running={app.state === 'running'} />
            ) : (
              <Text size="sm" c="dimmed">
                The machine is not available.
              </Text>
            )}
          </Tabs.Panel>

          {canAdmin && advanced ? (
            <Tabs.Panel value="console" pt="md">
              {host ? (
                <Suspense fallback={<Loader aria-label="Loading shell" />}>
                  <Terminal
                    hostId={host.id}
                    appId={app.id}
                    mode="exec"
                    running={app.state === 'running'}
                    label={`Shell for ${app.displayName ?? app.name}`}
                  />
                </Suspense>
              ) : (
                <Text size="sm" c="dimmed">
                  The machine is not available.
                </Text>
              )}
            </Tabs.Panel>
          ) : null}
        </Tabs>
      </Stack>

      <Modal
        closeButtonProps={{ 'aria-label': 'Close' }}
        opened={confirmRemove}
        onClose={() => setConfirmRemove(false)}
        title="Remove this app?"
      >
        <Text size="sm">The app is removed from the machine. Its files are kept.</Text>
        <Group justify="flex-end" mt="lg">
          <Button variant="default" onClick={() => setConfirmRemove(false)}>
            Keep it
          </Button>
          <Button color="red" onClick={() => void deleteApp()} loading={remove.isPending}>
            Remove {app.name}
          </Button>
        </Group>
      </Modal>
    </Shell>
  );
}
