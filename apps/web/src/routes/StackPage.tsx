import {
  Alert,
  Badge,
  Box,
  Button,
  Card,
  Checkbox,
  Group,
  Loader,
  Modal,
  Stack,
  Table,
  Tabs,
  Text,
} from '@mantine/core';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useBlocker, useNavigate, useParams } from '@tanstack/react-router';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';

import type { AppSummary, StackSummary } from '@sett/shared';

import { ApiError } from '../api/client';
import {
  useAdoptStack,
  useCheckStackUpdates,
  useDeleteStack,
  useMe,
  useRollbackStack,
  useSetupStatus,
  useStack,
  useStackAction,
  useStackLogs,
  useStackRollbacks,
  useUpdateStack,
  useUpdates,
} from '../api/queries';
// CodeMirror is large and only the Files tab needs it.
const Editor = lazy(() =>
  import('../components/Editor').then((module) => ({ default: module.Editor })),
);
import { JobProgress } from '../components/JobProgress';
import { Shell } from '../components/Shell';
import { useAdvanced } from '../advanced';
import { StatusDot, type DotState } from '../components/StatusDot';
import { appStatus } from '../components/app-status';
import { useEventBus } from '../hooks/useEventBus';

type ConfirmKind = 'down' | 'update' | 'delete' | 'adopt' | null;

export function StackPage() {
  const { stackId } = useParams({ from: '/stacks/$stackId' });
  const navigate = useNavigate();
  const { advanced } = useAdvanced();
  const updates = useUpdates();
  const checkUpdates = useCheckStackUpdates();
  const rollbacks = useStackRollbacks(stackId);
  const rollback = useRollbackStack(stackId);
  const stackChecks = (updates.data?.all ?? []).filter((check) => check.stackId === stackId);
  const queryClient = useQueryClient();
  const setup = useSetupStatus();
  const me = useMe();
  const detail = useStack(stackId);
  const update = useUpdateStack();
  const action = useStackAction();
  const adopt = useAdoptStack();
  const remove = useDeleteStack();

  const [tab, setTab] = useState<string | null>('overview');
  const [savedCompose, setSavedCompose] = useState('');
  const [savedEnv, setSavedEnv] = useState('');
  const [compose, setCompose] = useState('');
  const [env, setEnv] = useState('');
  const [confirmKind, setConfirmKind] = useState<ConfirmKind>(null);
  const [deleteFiles, setDeleteFiles] = useState(false);
  const [eraseFiles, setEraseFiles] = useState(false);
  const [activeJob, setActiveJob] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loadedId = useRef<string | null>(null);

  useEffect(() => {
    if (setup.data?.needsAdmin) {
      void navigate({ to: '/setup' });
      return;
    }
    if (me.isError) void navigate({ to: '/login' });
  }, [setup.data?.needsAdmin, me.isError, navigate]);

  const stack = detail.data;
  useEffect(() => {
    if (!stack || loadedId.current === stack.id) return;
    loadedId.current = stack.id;
    setSavedCompose(stack.compose);
    setSavedEnv(stack.env ?? '');
    setCompose(stack.compose);
    setEnv(stack.env ?? '');
  }, [stack]);

  useEventBus({
    enabled: stack !== undefined,
    onEvent: (event) => {
      if (event.type === 'app.state' || event.type === 'stack.state') {
        void queryClient.invalidateQueries({ queryKey: ['stack', stackId] });
        void queryClient.invalidateQueries({ queryKey: ['stacks'] });
        void queryClient.invalidateQueries({ queryKey: ['stack-logs', stackId] });
        void queryClient.invalidateQueries({ queryKey: ['apps'] });
      }
    },
    onGap: () => {
      void queryClient.invalidateQueries({ queryKey: ['stack', stackId] });
    },
  });

  const dirty = compose !== savedCompose || env !== savedEnv;
  const blocker = useBlocker({
    shouldBlockFn: useCallback(() => true, []),
    enableBeforeUnload: dirty,
    disabled: !dirty,
    withResolver: true,
  });
  const hasRunning = stack?.services.some((service) => service.state === 'running') ?? false;
  const logs = useStackLogs(stackId, hasRunning);

  if (detail.isLoading) {
    return (
      <Shell>
        <Group justify="center" py="xl">
          <Loader role="status" aria-label="Loading stack" />
        </Group>
      </Shell>
    );
  }

  if (detail.isError || !stack) {
    const gone = detail.error instanceof ApiError && detail.error.status === 404;
    return (
      <Shell>
        <Alert color="red" title={gone ? 'That stack is not here' : 'The stack could not load'}>
          {gone
            ? 'It may have been removed. Open the stack list to see what is running now.'
            : detail.error instanceof Error
              ? detail.error.message
              : 'Sett could not read that stack. Try again.'}
        </Alert>
        <Button component={Link} to="/stacks" variant="default" mt="md">
          Back to stacks
        </Button>
      </Shell>
    );
  }

  const canOperate = me.data?.permissions.canOperate ?? false;
  const canAdmin = me.data?.permissions.canAdmin ?? false;
  const editable = stack.editable && canOperate;
  const busy = update.isPending || action.isPending || adopt.isPending || remove.isPending;

  async function runAction(verb: string, confirm?: boolean): Promise<void> {
    setError(null);
    try {
      const result = await action.mutateAsync({ stackId, action: verb, confirm });
      setActiveJob(result.jobId);
      setConfirmKind(null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Sett could not reach that stack.');
      setConfirmKind(null);
    }
  }

  const buildUpdateInput = () => {
    const input: { compose?: string; env?: string } = {};
    if (compose !== savedCompose) input.compose = compose;
    if (env !== savedEnv || stack.env === null) input.env = env;
    return input;
  };

  async function save(andDeploy: boolean): Promise<void> {
    setError(null);
    try {
      const input = buildUpdateInput();
      if (input.compose === undefined && input.env === undefined) return;
      const next = await update.mutateAsync({ stackId, input });
      loadedId.current = next.id;
      setSavedCompose(next.compose);
      setSavedEnv(next.env ?? '');
      setCompose(next.compose);
      setEnv(next.env ?? '');
      if (andDeploy) {
        const result = await action.mutateAsync({ stackId, action: 'up' });
        setActiveJob(result.jobId);
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Sett could not save that stack file.');
    }
  }

  async function doAdopt(): Promise<void> {
    setError(null);
    try {
      const next = await adopt.mutateAsync({ stackId });
      loadedId.current = next.id;
      setSavedCompose(next.compose);
      setSavedEnv(next.env ?? '');
      setCompose(next.compose);
      setEnv(next.env ?? '');
      setConfirmKind(null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Sett could not adopt that stack.');
      setConfirmKind(null);
    }
  }

  async function doDelete(): Promise<void> {
    setError(null);
    try {
      await remove.mutateAsync({ stackId, deleteFiles, eraseFiles });
      void navigate({ to: '/stacks' });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Sett could not remove that stack.');
      setConfirmKind(null);
    }
  }

  return (
    <Shell>
      <Stack gap="md">
        <Button component={Link} to="/stacks" variant="subtle" size="compact-sm" w="fit-content">
          ← All stacks
        </Button>

        <Group justify="space-between" align="flex-start">
          <Stack gap={4}>
            <Group gap="xs">
              <h1 className="sett-page-title">{stack.name}</h1>
              {stack.source === 'imported' ? (
                <Badge variant="light" color="yellow">
                  Imported
                </Badge>
              ) : null}
              {!stack.editable ? (
                <Badge variant="light" color="gray">
                  Read only
                </Badge>
              ) : null}
            </Group>
            <Text size="sm" c="dimmed" ff="monospace">
              {stack.path}
            </Text>
          </Stack>
          {canOperate || canAdmin ? (
            <Group gap="xs">
              {canOperate ? (
                <>
                  <Button
                    variant="default"
                    onClick={() => void runAction('up')}
                    loading={action.isPending && action.variables?.action === 'up'}
                    disabled={busy}
                  >
                    Start
                  </Button>
                  <Button
                    variant="default"
                    onClick={() => setConfirmKind('down')}
                    disabled={busy || !hasRunning}
                  >
                    Stop
                  </Button>
                  <Button
                    variant="default"
                    onClick={() => void runAction('restart')}
                    loading={action.isPending && action.variables?.action === 'restart'}
                    disabled={busy}
                  >
                    Restart
                  </Button>
                  <Button
                    variant="default"
                    onClick={() => void runAction('pull')}
                    loading={action.isPending && action.variables?.action === 'pull'}
                    disabled={busy}
                  >
                    Pull images
                  </Button>
                  <Button
                    variant="default"
                    onClick={() => setConfirmKind('update')}
                    disabled={busy}
                  >
                    Update
                  </Button>
                </>
              ) : null}
              {canAdmin && !stack.editable ? (
                <Button variant="default" onClick={() => setConfirmKind('adopt')} disabled={busy}>
                  Adopt
                </Button>
              ) : null}
              {canAdmin ? (
                <Button
                  color="red"
                  variant="subtle"
                  onClick={() => setConfirmKind('delete')}
                  disabled={busy}
                >
                  Delete
                </Button>
              ) : null}
            </Group>
          ) : null}
        </Group>

        {error ? (
          <Alert color="red" title="That did not happen">
            {error}
          </Alert>
        ) : null}

        {activeJob ? (
          <Card withBorder radius="md" padding="md">
            <Group justify="space-between" mb="xs">
              <Text fw={600} size="sm">
                {stack.name}
              </Text>
              <Button size="xs" variant="subtle" onClick={() => setActiveJob(null)}>
                Hide
              </Button>
            </Group>
            <JobProgress
              jobId={activeJob}
              onDone={() => {
                void queryClient.invalidateQueries({ queryKey: ['stack', stackId] });
                void queryClient.invalidateQueries({ queryKey: ['stacks'] });
                void queryClient.invalidateQueries({ queryKey: ['apps'] });
                void queryClient.invalidateQueries({ queryKey: ['stack-logs', stackId] });
              }}
            />
          </Card>
        ) : null}

        {!stack.editable ? (
          <Alert color="yellow" title="This stack lives outside Sett">
            It was created somewhere else, so Sett shows it and can run its actions, but will not
            change its files until an administrator adopts it.
          </Alert>
        ) : null}

        <Card withBorder radius="md" padding="md">
          <Group justify="space-between" mb="xs" wrap="wrap">
            <div>
              <Text fw={600}>Image updates</Text>
              <Text size="xs" c="dimmed">
                Compared with the registry without downloading anything.
              </Text>
            </div>
            <Group gap="xs">
              {canAdmin && (rollbacks.data?.length ?? 0) > 0 ? (
                <Button
                  variant="default"
                  size="compact-sm"
                  loading={rollback.isPending}
                  onClick={() =>
                    rollback.mutate(undefined, {
                      onSuccess: (result) => setActiveJob(result.jobId),
                    })
                  }
                >
                  Go back to the previous version
                </Button>
              ) : null}
              {canOperate ? (
                <Button
                  variant="default"
                  size="compact-sm"
                  loading={checkUpdates.isPending}
                  onClick={() => checkUpdates.mutate(stackId)}
                >
                  Check now
                </Button>
              ) : null}
            </Group>
          </Group>
          {stackChecks.length === 0 ? (
            <Text size="sm" c="dimmed">
              Not checked yet. “Check now” asks the registry for each image.
            </Text>
          ) : (
            <Table.ScrollContainer minWidth={560}>
              <Table verticalSpacing="xs">
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Service</Table.Th>
                    <Table.Th>Image</Table.Th>
                    <Table.Th>State</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {stackChecks.map((check) => (
                    <Table.Tr key={`${check.stackId}:${check.service}`}>
                      <Table.Td>{check.service}</Table.Td>
                      <Table.Td>
                        <Text size="sm" ff="monospace">
                          {check.image}
                        </Text>
                      </Table.Td>
                      <Table.Td>
                        <Group gap="xs">
                          <Badge
                            variant="light"
                            color={check.pinned ? 'gray' : check.updateAvailable ? 'blue' : 'green'}
                          >
                            {check.pinned
                              ? 'Pinned'
                              : check.updateAvailable
                                ? 'Update'
                                : 'Up to date'}
                          </Badge>
                          {check.note ? (
                            <Text size="xs" c="dimmed">
                              {check.note}
                            </Text>
                          ) : null}
                        </Group>
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </Table.ScrollContainer>
          )}
        </Card>

        <Tabs value={tab} onChange={setTab}>
          <Tabs.List>
            <Tabs.Tab value="overview">Overview</Tabs.Tab>
            {advanced ? <Tabs.Tab value="editor">Files</Tabs.Tab> : null}
            <Tabs.Tab value="logs">Logs</Tabs.Tab>
          </Tabs.List>

          <Tabs.Panel value="overview" pt="md">
            <Card withBorder radius="md" padding="md">
              <Text fw={600} mb="xs">
                Services
              </Text>
              {stack.services.length === 0 ? (
                <Text size="sm" c="dimmed">
                  No containers are running for this stack yet. Use Start to bring it up.
                </Text>
              ) : (
                <Table>
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>Status</Table.Th>
                      <Table.Th>Service</Table.Th>
                      <Table.Th>Image</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {stack.services.map((service) => (
                      <Table.Tr key={service.name}>
                        <Table.Td>
                          <StatusDot state={serviceState(service)} />
                        </Table.Td>
                        <Table.Td>
                          {service.appId ? (
                            <Link
                              to="/apps/$appId"
                              params={{ appId: service.appId }}
                              style={{ textDecoration: 'none' }}
                            >
                              <Text size="sm" fw={500}>
                                {service.name}
                              </Text>
                            </Link>
                          ) : (
                            <Text size="sm">{service.name}</Text>
                          )}
                        </Table.Td>
                        <Table.Td>
                          <Text size="sm" c="dimmed">
                            {service.image ?? '—'}
                          </Text>
                        </Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              )}
            </Card>
          </Tabs.Panel>

          <Tabs.Panel value="editor" pt="md">
            <Stack gap="md">
              {!editable ? (
                <Alert color="gray" title={stack.editable ? 'View only' : 'Read only'}>
                  {stack.editable
                    ? 'Only an operator can change the files of a stack.'
                    : 'This stack is shown as it is. An administrator can adopt it to make it editable here.'}
                </Alert>
              ) : null}
              <Card withBorder radius="md" padding="md">
                <Suspense fallback={<Loader aria-label="Loading editor" />}>
                  <Editor
                    label="compose.yaml"
                    language="yaml"
                    value={compose}
                    onChange={setCompose}
                    readOnly={!editable}
                    dirty={compose !== savedCompose}
                    saving={
                      update.isPending || (action.isPending && action.variables?.action === 'up')
                    }
                    onCancel={() => setCompose(savedCompose)}
                    onSave={() => void save(false)}
                    onSaveAndDeploy={() => void save(true)}
                  />
                </Suspense>
              </Card>
              <Card withBorder radius="md" padding="md">
                <Suspense fallback={<Loader aria-label="Loading editor" />}>
                  <Editor
                    label=".env"
                    language="env"
                    value={env}
                    onChange={setEnv}
                    readOnly={!editable}
                    dirty={env !== savedEnv}
                    saving={
                      update.isPending || (action.isPending && action.variables?.action === 'up')
                    }
                    onCancel={() => {
                      setEnv(savedEnv);
                    }}
                    onSave={() => void save(false)}
                    onSaveAndDeploy={() => void save(true)}
                  />
                </Suspense>
                <Text size="xs" c="dimmed" mt="xs">
                  Hidden values show as dots. Leave a dotted value alone to keep the stored secret.
                </Text>
              </Card>
            </Stack>
          </Tabs.Panel>

          <Tabs.Panel value="logs" pt="md">
            <Card withBorder radius="md" padding="md">
              <Group justify="space-between" mb="xs">
                <Text fw={600}>Recent output</Text>
                {logs.isFetching ? (
                  <Text size="xs" c="dimmed">
                    Refreshing…
                  </Text>
                ) : null}
              </Group>
              {logs.isError ? (
                <Alert color="yellow" title="The stack output could not be read">
                  {logs.error instanceof Error ? logs.error.message : 'Try again in a moment.'}
                </Alert>
              ) : logs.data && logs.data.lines.length > 0 ? (
                <Box
                  style={{
                    background: '#111418',
                    borderRadius: 8,
                    padding: 12,
                    maxHeight: 420,
                    overflowY: 'auto',
                  }}
                  aria-label="Stack logs"
                >
                  <pre
                    style={{
                      margin: 0,
                      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                      fontSize: 12,
                      color: '#e6e9ee',
                      whiteSpace: 'pre-wrap',
                    }}
                  >
                    {logs.data.lines.map((line) => `[${line.service}] ${line.text}`).join('\n')}
                  </pre>
                </Box>
              ) : (
                <Text size="sm" c="dimmed">
                  {hasRunning
                    ? 'No output yet. Lines appear here as the services write them.'
                    : 'Start the stack to see its output.'}
                </Text>
              )}
            </Card>
          </Tabs.Panel>
        </Tabs>
      </Stack>

      <Modal
        closeButtonProps={{ 'aria-label': 'Close' }}
        opened={confirmKind === 'down'}
        onClose={() => setConfirmKind(null)}
        title="Stop this stack?"
      >
        <Text size="sm">
          The services in {stack.name} stop. Their files and stored data are kept.
        </Text>
        <Group justify="flex-end" mt="lg">
          <Button variant="default" onClick={() => setConfirmKind(null)}>
            Keep running
          </Button>
          <Button
            color="red"
            onClick={() => void runAction('down', true)}
            loading={action.isPending}
          >
            Stop {stack.name}
          </Button>
        </Group>
      </Modal>

      <Modal
        closeButtonProps={{ 'aria-label': 'Close' }}
        opened={confirmKind === 'update'}
        onClose={() => setConfirmKind(null)}
        title="Update this stack?"
      >
        <Text size="sm">
          Sett downloads the newest images and recreates the services. Your files and stored data
          are kept.
        </Text>
        <Group justify="flex-end" mt="lg">
          <Button variant="default" onClick={() => setConfirmKind(null)}>
            Cancel
          </Button>
          <Button onClick={() => void runAction('update')} loading={action.isPending}>
            Update {stack.name}
          </Button>
        </Group>
      </Modal>

      <Modal
        closeButtonProps={{ 'aria-label': 'Close' }}
        opened={confirmKind === 'adopt'}
        onClose={() => setConfirmKind(null)}
        title="Adopt this stack?"
      >
        <Text size="sm">
          Sett records the existing folder {stack.path} as managed. Nothing is moved or copied, and
          the files become editable here.
        </Text>
        <Group justify="flex-end" mt="lg">
          <Button variant="default" onClick={() => setConfirmKind(null)}>
            Cancel
          </Button>
          <Button onClick={() => void doAdopt()} loading={adopt.isPending}>
            Adopt {stack.name}
          </Button>
        </Group>
      </Modal>

      <Modal
        closeButtonProps={{ 'aria-label': 'Close' }}
        opened={confirmKind === 'delete'}
        onClose={() => setConfirmKind(null)}
        title="Delete this stack?"
      >
        <Stack gap="sm">
          <Text size="sm">
            The services in {stack.name} are stopped and the stack is removed from Sett. Stored data
            volumes are never deleted.
          </Text>
          <Checkbox
            checked={deleteFiles}
            onChange={(event) => setDeleteFiles(event.currentTarget.checked)}
            label="Also delete the compose and env files Sett manages"
            description="Other files and data folders in the stack folder are kept."
          />
          <Checkbox
            checked={eraseFiles}
            onChange={(event) => setEraseFiles(event.currentTarget.checked)}
            color="red"
            label="Erase the whole stack folder"
            description="Deletes everything under the stack folder, data included. Only a stack Sett created can be erased, and this cannot be undone."
          />
        </Stack>
        <Group justify="flex-end" mt="lg">
          <Button variant="default" onClick={() => setConfirmKind(null)}>
            Keep stack
          </Button>
          <Button color="red" onClick={() => void doDelete()} loading={remove.isPending}>
            Delete {stack.name}
          </Button>
        </Group>
      </Modal>

      <Modal
        closeButtonProps={{ 'aria-label': 'Close' }}
        opened={blocker.status === 'blocked'}
        onClose={() => blocker.reset?.()}
        title="Leave without saving?"
      >
        <Text size="sm">Your edits to {stack.name} have not been saved yet.</Text>
        <Group justify="flex-end" mt="lg">
          <Button variant="default" onClick={() => blocker.reset?.()}>
            Stay here
          </Button>
          <Button color="red" onClick={() => blocker.proceed?.()}>
            Leave and discard changes
          </Button>
        </Group>
      </Modal>
    </Shell>
  );
}

function serviceState(service: StackSummary['services'][number]): DotState {
  if (service.state === null) return 'unknown';
  return appStatus({
    state: service.state,
    health: 'none',
    exitCode: null,
  } as AppSummary).state;
}
