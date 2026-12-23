import {
  Alert,
  Badge,
  Button,
  Group,
  Loader,
  Stack,
  Table,
  Text,
  TextInput,
  VisuallyHidden,
} from '@mantine/core';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useState, type ReactNode } from 'react';

import type { StackSummary } from '@sett/shared';

import { useMe, useSetupStatus, useStacks, useUpdates } from '../api/queries';
import { Shell } from '../components/Shell';
import { useSelectedHost } from '../host-context';
import { TableSkeleton } from '../components/TableSkeleton';
import { useEventBus } from '../hooks/useEventBus';

export function Stacks() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const setup = useSetupStatus();
  const me = useMe();
  const { selected, localHost: host, select } = useSelectedHost();
  const stacks = useStacks(host?.id ?? null);
  const [search, setSearch] = useState('');

  useEffect(() => {
    if (setup.data?.needsAdmin) {
      void navigate({ to: '/setup' });
      return;
    }
    if (me.isError) void navigate({ to: '/login' });
  }, [setup.data?.needsAdmin, me.isError, navigate]);

  useEventBus({
    enabled: host !== null,
    onEvent: (event) => {
      if (event.type === 'app.state' || event.type === 'stack.state') {
        void queryClient.invalidateQueries({ queryKey: ['stacks'] });
        void queryClient.invalidateQueries({ queryKey: ['apps'] });
      }
    },
    onGap: () => {
      void queryClient.invalidateQueries({ queryKey: ['stacks'] });
      void queryClient.invalidateQueries({ queryKey: ['apps'] });
    },
  });

  const canOperate = me.data?.permissions.canOperate ?? false;
  const updates = useUpdates();
  const needle = search.trim().toLowerCase();
  const visibleStacks = (stacks.data ?? []).filter((stack) =>
    stack.name.toLowerCase().includes(needle),
  );
  const stacksWithUpdates = new Set(
    (updates.data?.all ?? [])
      .filter((check) => check.updateAvailable)
      .map((check) => check.stackId),
  );

  if (setup.isLoading || me.isLoading) {
    return (
      <Shell>
        <Group justify="center" py="xl">
          <Loader role="status" aria-label="Loading stacks" />
        </Group>
      </Shell>
    );
  }

  return (
    <Shell>
      <Stack gap="md">
        <Group justify="space-between">
          <div>
            <h1 className="sett-page-title">Stacks</h1>
          </div>
          <Group gap="sm">
            <TextInput
              placeholder="Search stacks"
              value={search}
              onChange={(event) => setSearch(event.currentTarget.value)}
              aria-label="Search stacks"
              w={220}
            />
            {canOperate ? (
              <Button component={Link} to="/stacks/new">
                New stack
              </Button>
            ) : null}
          </Group>
        </Group>

        {selected && host && selected.id !== host.id ? (
          <Alert color="gray" title={`Showing ${host.name}`}>
            <Text size="sm">Stacks on {selected.name} are not managed yet.</Text>
            <Button size="xs" variant="default" mt="sm" onClick={() => select(host.id)}>
              Switch back to {host.name}
            </Button>
          </Alert>
        ) : null}

        {stacks.isError ? (
          <Alert color="red" title="The stack list could not load">
            <Text size="sm">
              {stacks.error instanceof Error
                ? stacks.error.message
                : 'Reload the page. If it keeps happening, check that Docker is running on this machine.'}
            </Text>
            <Button size="xs" variant="default" mt="sm" onClick={() => void stacks.refetch()}>
              Try again
            </Button>
          </Alert>
        ) : null}

        {stacks.isLoading ? <TableSkeleton rows={4} columns={5} /> : null}

        {stacks.data && stacks.data.length > 0 ? (
          <Table.ScrollContainer minWidth={640}>
            <Table highlightOnHover verticalSpacing="sm">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Stack</Table.Th>
                  <Table.Th>Status</Table.Th>
                  <Table.Th>Services</Table.Th>
                  <Table.Th>Where it lives</Table.Th>
                  <Table.Th>
                    <VisuallyHidden>Actions</VisuallyHidden>
                  </Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {visibleStacks.map((stack) => (
                  <Table.Tr key={stack.id}>
                    <Table.Td>
                      <Group gap="xs">
                        <Link
                          to="/stacks/$stackId"
                          params={{ stackId: stack.id }}
                          style={{ textDecoration: 'none' }}
                        >
                          <Text size="sm" fw={600}>
                            {stack.name}
                          </Text>
                        </Link>
                        {stack.editable ? null : (
                          <Badge size="xs" variant="light" color="gray">
                            Read only
                          </Badge>
                        )}
                        {stack.source === 'imported' ? (
                          <Badge size="xs" variant="light" color="yellow">
                            Imported
                          </Badge>
                        ) : null}
                        {stacksWithUpdates.has(stack.id) ? (
                          <Badge size="xs" variant="light" color="blue">
                            Update
                          </Badge>
                        ) : null}
                      </Group>
                    </Table.Td>
                    <Table.Td>
                      <Text size="sm">
                        {stack.total === 0
                          ? 'Not started'
                          : `${stack.running} of ${stack.total} running`}
                      </Text>
                    </Table.Td>
                    <Table.Td>
                      <Text size="sm" c="dimmed">
                        {serviceNames(stack)}
                      </Text>
                    </Table.Td>
                    <Table.Td>
                      <Text size="sm" c="dimmed" ff="monospace">
                        {stack.path}
                      </Text>
                    </Table.Td>
                    <Table.Td>
                      <Group justify="flex-end">
                        <Button
                          size="compact-xs"
                          variant="subtle"
                          onClick={() =>
                            void navigate({ to: '/stacks/$stackId', params: { stackId: stack.id } })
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

        {!stacks.isLoading &&
        !stacks.isError &&
        (stacks.data?.length ?? 0) > 0 &&
        visibleStacks.length === 0 ? (
          <Text size="sm" c="dimmed">
            No stack matches "{search.trim()}".
          </Text>
        ) : null}

        {!stacks.isLoading && !stacks.isError && stacks.data?.length === 0 ? (
          <EmptyStacks canOperate={canOperate} />
        ) : null}
      </Stack>
    </Shell>
  );
}

function EmptyStacks({ canOperate }: { canOperate: boolean }): ReactNode {
  return (
    <Stack gap="xs" align="flex-start">
      <Text c="dimmed" size="sm">
        No stacks yet. Add your first stack from a template, or paste a Compose file.
      </Text>
      {canOperate ? (
        <Button component={Link} to="/stacks/new" variant="default">
          Add your first stack
        </Button>
      ) : null}
    </Stack>
  );
}

function serviceNames(stack: StackSummary): string {
  if (stack.services.length === 0) return '—';
  return stack.services.map((service) => service.name).join(', ');
}
