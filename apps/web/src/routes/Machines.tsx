import {
  Alert,
  Button,
  Code,
  Group,
  Loader,
  Modal,
  Progress,
  Stack,
  Table,
  Tooltip,
  Text,
  TextInput,
  VisuallyHidden,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';

import { useCreatePairing, useHosts, useMe, useSetupStatus } from '../api/queries';
import { copyText } from '../clipboard';
import { Shell } from '../components/Shell';
import { TableSkeleton } from '../components/TableSkeleton';
import { StatusDot, type DotState } from '../components/StatusDot';
import { formatPercent, formatWhen } from '../format';
import { useEventBus } from '../hooks/useEventBus';

/**
 * The command is one shell line, but nobody reads it that way. Breaking before
 * each flag keeps it copyable as a shell continuation (the trailing backslash)
 * while the Copy button still copies the exact one-liner.
 */
function prettyCommand(command: string): string {
  return command
    .replace(' --hub ', ' \\\n  --hub ')
    .replace(' --token ', ' \\\n  --token ')
    .replace(' --key ', ' \\\n  --key ');
}

function dotState(status: string): DotState {
  if (status === 'online') return 'online';
  if (status === 'degraded') return 'degraded';
  if (status === 'offline') return 'offline';
  return 'unknown';
}

export function Machines() {
  const navigate = useNavigate();
  const setup = useSetupStatus();
  const me = useMe();
  const queryClient = useQueryClient();
  const [adding, setAdding] = useState(false);
  // The columns on this page come from the hosts list, and the unfiltered
  // event stream does not carry host metrics, so the list is fetched again
  // every few seconds while the page is open.
  const hosts = useHosts(5000);

  useEffect(() => {
    if (setup.data?.needsAdmin) {
      void navigate({ to: '/setup' });
      return;
    }
    if (me.isError) void navigate({ to: '/login' });
  }, [setup.data?.needsAdmin, me.isError, navigate]);

  useEventBus({
    onEvent: (event) => {
      if (event.type === 'host.status') {
        void queryClient.invalidateQueries({ queryKey: ['hosts'] });
        void queryClient.invalidateQueries({ queryKey: ['host', event.hostId] });
      }
    },
    onGap: () => {
      void queryClient.invalidateQueries({ queryKey: ['hosts'] });
    },
  });

  if (setup.isLoading || me.isLoading) {
    return (
      <Shell>
        <Group justify="center" py="xl">
          <Loader role="status" aria-label="Loading machines" />
        </Group>
      </Shell>
    );
  }

  const canAdmin = me.data?.permissions.canAdmin ?? false;

  return (
    <Shell>
      <Stack gap="md">
        <Group justify="space-between">
          <div>
            <h1 className="sett-page-title">Machines</h1>
          </div>
          {canAdmin ? <Button onClick={() => setAdding(true)}>Add machine</Button> : null}
        </Group>

        {hosts.isError ? (
          <Alert color="red" title="The machine list could not load">
            {hosts.error instanceof Error ? hosts.error.message : 'Reload the page to try again.'}
          </Alert>
        ) : null}

        {hosts.isLoading ? <TableSkeleton rows={3} columns={6} /> : null}

        {hosts.data ? (
          <Table.ScrollContainer minWidth={720}>
            <Table highlightOnHover verticalSpacing="sm">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Machine</Table.Th>
                  <Table.Th>Status</Table.Th>
                  <Table.Th>CPU</Table.Th>
                  <Table.Th>Memory</Table.Th>
                  <Table.Th>Disk</Table.Th>
                  <Table.Th>Last seen</Table.Th>
                  <Table.Th>
                    <VisuallyHidden>Actions</VisuallyHidden>
                  </Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {hosts.data.map((host) => (
                  <Table.Tr key={host.id}>
                    <Table.Td>
                      <Link
                        to="/machines/$machineId"
                        params={{ machineId: host.id }}
                        style={{ textDecoration: 'none' }}
                      >
                        <Text size="sm" fw={600}>
                          {host.name}
                        </Text>
                      </Link>
                      <Text size="xs" c="dimmed">
                        {host.kind === 'local' ? 'This machine' : 'Remote'}
                      </Text>
                    </Table.Td>
                    <Table.Td>
                      <StatusDot state={dotState(host.status)} />
                    </Table.Td>
                    <Table.Td>
                      <Gauge value={host.metrics?.cpuPct} label="CPU, across all cores" />
                    </Table.Td>
                    <Table.Td>
                      <Gauge value={host.metrics?.memPct} label="Memory in use" />
                    </Table.Td>
                    <Table.Td>
                      <Gauge value={host.metrics?.diskPct} label="The fullest filesystem" />
                    </Table.Td>
                    <Table.Td>
                      <Text size="sm" c="dimmed">
                        {host.status === 'online' ? 'Just now' : formatWhen(host.lastSeenAt)}
                      </Text>
                    </Table.Td>
                    <Table.Td>
                      <Group justify="flex-end">
                        <Button
                          size="compact-xs"
                          variant="subtle"
                          onClick={() =>
                            void navigate({
                              to: '/machines/$machineId',
                              params: { machineId: host.id },
                            })
                          }
                        >
                          Open
                        </Button>
                      </Group>
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        ) : null}

        <AddMachineModal
          opened={adding}
          onClose={() => setAdding(false)}
          existingIds={(hosts.data ?? []).map((host) => host.id)}
          onConnected={(hostId) => {
            setAdding(false);
            void navigate({ to: '/machines/$machineId', params: { machineId: hostId } });
          }}
        />
      </Stack>
    </Shell>
  );
}

function AddMachineModal({
  opened,
  onClose,
  existingIds,
  onConnected,
}: {
  opened: boolean;
  onClose: () => void;
  existingIds: string[];
  onConnected: (hostId: string) => void;
}) {
  const create = useCreatePairing();
  const hosts = useHosts(opened ? 2000 : false);
  const [name, setName] = useState('');
  const [command, setCommand] = useState<string | null>(null);
  const [connectedName, setConnectedName] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const baseline = useRef<string[]>([]);
  const expiryTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (!opened) {
      setName('');
      setCommand(null);
      setConnectedName(null);
      setExpired(false);
      setFailure(null);
      window.clearTimeout(expiryTimer.current);
    }
  }, [opened]);

  useEffect(() => () => window.clearTimeout(expiryTimer.current), []);

  useEffect(() => {
    if (!command || connectedName) return;
    const fresh = (hosts.data ?? []).find(
      (host) => host.kind === 'agent' && !baseline.current.includes(host.id),
    );
    if (fresh) {
      setConnectedName(fresh.name);
      onConnected(fresh.id);
    }
  }, [hosts.data, command, connectedName, onConnected]);

  async function start(): Promise<void> {
    baseline.current = hosts.data?.map((host) => host.id) ?? existingIds;
    try {
      const result = await create.mutateAsync(name.trim() ? { name: name.trim() } : {});
      setCommand(result.installCommand);
      setExpired(false);
      setFailure(null);
      window.clearTimeout(expiryTimer.current);
      expiryTimer.current = window.setTimeout(
        () => setExpired(true),
        Math.max(0, result.expiresAt - Date.now()),
      );
    } catch (error) {
      // Caught here as well as by the mutation: the command view has no form
      // under it, and the person there still needs to see what went wrong.
      setFailure(
        error instanceof Error
          ? error.message
          : 'Sett could not make a pairing command. Try again in a moment.',
      );
    }
  }

  async function copy(): Promise<void> {
    if (!command) return;
    const copied = await copyText(command);
    notifications.show(
      copied
        ? { color: 'green', message: 'Command copied.' }
        : {
            color: 'red',
            message: 'This browser refused the clipboard. Select the command and copy it yourself.',
          },
    );
  }

  return (
    <Modal
      closeButtonProps={{ 'aria-label': 'Close' }}
      opened={opened}
      onClose={onClose}
      title="Add machine"
      size="lg"
      closeOnClickOutside={connectedName === null}
    >
      <Stack gap="md">
        {connectedName ? (
          <>
            <Alert color="green" title={`${connectedName} is connected`}>
              Its metrics and apps now appear in Sett.
            </Alert>
            <Group justify="flex-end">
              <Button onClick={onClose}>Done</Button>
            </Group>
          </>
        ) : command ? (
          <>
            <Text size="sm">
              Run this command on the other machine with sudo. It only works once and expires in 15
              minutes.
            </Text>
            {failure ? <Alert color="red">{failure}</Alert> : null}
            <Code
              block
              style={{
                whiteSpace: 'pre-wrap',
                overflowWrap: 'anywhere',
                wordBreak: 'break-word',
                minWidth: 0,
                maxWidth: '100%',
              }}
            >
              {prettyCommand(command)}
            </Code>
            <Group>
              <Button variant="default" onClick={() => void copy()}>
                Copy command
              </Button>
              <Button variant="subtle" onClick={() => void start()} loading={create.isPending}>
                New command
              </Button>
            </Group>
            {expired ? (
              <Alert color="yellow" title="That command expired">
                Close this dialog and add the machine again to get a new command.
              </Alert>
            ) : (
              <Group gap="sm">
                <Loader role="status" size="sm" aria-label="Waiting for the machine" />
                <Text size="sm" c="dimmed">
                  Waiting for the machine to connect…
                </Text>
              </Group>
            )}
          </>
        ) : (
          <>
            <Text size="sm">
              Give the machine a name you will recognise. Sett will show a one-line command to run
              on it.
            </Text>
            <TextInput
              label="Machine name"
              placeholder="nas"
              value={name}
              onChange={(event) => setName(event.currentTarget.value)}
            />
            {failure ? <Alert color="red">{failure}</Alert> : null}
            <Group justify="flex-end">
              <Button variant="default" onClick={onClose}>
                Cancel
              </Button>
              <Button onClick={() => void start()} loading={create.isPending}>
                Show command
              </Button>
            </Group>
          </>
        )}
      </Stack>
    </Modal>
  );
}

/**
 * A percentage a person can scan: the number, then how full that is. The
 * colour is the same meaning everywhere - green is room, amber is getting
 * full, red is act now - and the tooltip says what is being measured.
 */
function Gauge({ value, label }: { value?: number | null; label: string }) {
  if (value === null || value === undefined) {
    return (
      <Text size="sm" c="dimmed">
        –
      </Text>
    );
  }
  const pct = Math.min(100, Math.max(0, value));
  const color = pct >= 90 ? 'red' : pct >= 70 ? 'yellow' : 'green';
  return (
    <Tooltip label={label} withArrow>
      <div style={{ minWidth: 64 }} tabIndex={0}>
        <Text size="sm" style={{ fontVariantNumeric: 'tabular-nums' }}>
          {formatPercent(value)}
        </Text>
        <Progress
          value={pct}
          size={4}
          color={color}
          aria-label={`${label}: ${formatPercent(value)}`}
        />
      </div>
    </Tooltip>
  );
}
