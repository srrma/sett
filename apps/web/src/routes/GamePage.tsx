import {
  ActionIcon,
  Alert,
  Badge,
  Box,
  Breadcrumbs,
  Button,
  Card,
  Checkbox,
  FileButton,
  Group,
  Loader,
  Menu,
  Modal,
  NumberInput,
  Progress,
  Stack,
  Table,
  Tabs,
  Text,
  TextInput,
  Tooltip,
  VisuallyHidden,
} from '@mantine/core';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import '@xterm/xterm/css/xterm.css';

import {
  IconDots,
  IconDownload,
  IconEye,
  IconFile,
  IconFolder,
  IconFolderPlus,
  IconPencil,
  IconRefresh,
  IconTrash,
  IconUpload,
} from '@tabler/icons-react';
import { lazy, Suspense, useEffect, useState } from 'react';

import type { FileEntry } from '@sett/shared';

import { ApiError, apiGet, apiPost, apiPut } from '../api/client';
import {
  useDeleteGame,
  useGame,
  useGameAction,
  useGamePlayers,
  useMe,
  useSetGameLimits,
  useSetupStatus,
} from '../api/queries';
import { JobProgress } from '../components/JobProgress';
import { GameBackups } from '../components/GameBackups';

// xterm is large and only the Console tab needs it.
const GameConsole = lazy(() =>
  import('../components/GameConsole').then((module) => ({ default: module.GameConsole })),
);
import { useAdvanced } from '../advanced';
import { formatBytes, formatWhen } from '../format';
import { Shell } from '../components/Shell';
import { useEventBus } from '../hooks/useEventBus';

export function GamePage() {
  const { gameId } = useParams({ from: '/games/$gameId' });
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const setup = useSetupStatus();
  const me = useMe();
  const detail = useGame(gameId);
  const action = useGameAction();
  const setLimits = useSetGameLimits(gameId);
  const remove = useDeleteGame();
  const playersQuery = useGamePlayers(gameId);

  const [tab, setTab] = useState<string | null>('overview');
  const [activeJob, setActiveJob] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmStop, setConfirmStop] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmText, setConfirmText] = useState('');
  const [deleteData, setDeleteData] = useState(false);
  const [eraseData, setEraseData] = useState(false);
  const [limitsMemory, setLimitsMemory] = useState<number | null>(null);
  const [limitsCpus, setLimitsCpus] = useState<number | null>(null);
  const [confirmLimits, setConfirmLimits] = useState(false);

  const { advanced } = useAdvanced();
  useEffect(() => {
    if (setup.data?.needsAdmin) {
      void navigate({ to: '/setup' });
      return;
    }
    if (me.isError) void navigate({ to: '/login' });
  }, [setup.data?.needsAdmin, me.isError, navigate]);

  const game = detail.data;
  const players = playersQuery.data ?? game?.players ?? null;
  useEffect(() => {
    if (!game) return;
    setLimitsMemory((current) => current ?? game.limits.memoryMb);
    setLimitsCpus((current) => current ?? game.limits.cpus);
  }, [game]);

  useEventBus({
    enabled: game !== undefined,
    onEvent: (event) => {
      if (event.type === 'game.state' && event.gameId === gameId) {
        void detail.refetch();
      }
    },
  });

  if (detail.isLoading) {
    return (
      <Shell>
        <Group justify="center" py="xl">
          <Loader role="status" aria-label="Loading game" />
        </Group>
      </Shell>
    );
  }

  if (detail.isError || !game) {
    const gone = detail.error instanceof ApiError && detail.error.status === 404;
    return (
      <Shell>
        <Alert color="red" title={gone ? 'That game is not here' : 'The game could not load'}>
          {gone
            ? 'It may have been removed. Open the game list to see what exists now.'
            : detail.error instanceof Error
              ? detail.error.message
              : 'Sett could not read that game. Try again.'}
        </Alert>
        <Button component={Link} to="/games" variant="default" mt="md">
          Back to games
        </Button>
      </Shell>
    );
  }

  const canOperate = me.data?.permissions.canOperate ?? false;
  const canAdmin = me.data?.permissions.canAdmin ?? false;
  const running = game.state === 'running';
  const busy = action.isPending || remove.isPending || setLimits.isPending;

  async function runAction(verb: 'start' | 'stop' | 'restart'): Promise<void> {
    setError(null);
    try {
      const result = await action.mutateAsync({ gameId, action: verb });
      setActiveJob(result.jobId);
      setConfirmStop(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Sett could not reach that game.');
      setConfirmStop(false);
    }
  }

  async function saveLimits(): Promise<void> {
    if (limitsMemory === null || limitsCpus === null) return;
    setError(null);
    try {
      const result = await setLimits.mutateAsync({
        limits: { memoryMb: limitsMemory, cpus: limitsCpus },
        confirmRunning: running ? true : undefined,
      });
      setActiveJob(result.jobId);
      setConfirmLimits(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Sett could not change the limits.');
      setConfirmLimits(false);
    }
  }

  async function doDelete(): Promise<void> {
    setError(null);
    try {
      await remove.mutateAsync({
        gameId,
        input: { confirm: true, confirmText, deleteData, eraseData },
      });
      void navigate({ to: '/games' });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Sett could not remove that game.');
      setConfirmDelete(false);
    }
  }

  return (
    <Shell>
      <Stack gap="md">
        <Button component={Link} to="/games" variant="subtle" size="compact-sm" w="fit-content">
          ← All games
        </Button>

        <Group justify="space-between" align="flex-start">
          <Stack gap={4}>
            <Group gap="xs">
              <h1 className="sett-page-title">{game.name}</h1>
              <Badge
                variant="light"
                color={running ? 'green' : game.state === 'starting' ? 'blue' : 'gray'}
              >
                {game.state === 'running'
                  ? 'Running'
                  : game.state === 'starting'
                    ? 'Starting'
                    : game.state === 'stopping'
                      ? 'Stopping'
                      : 'Stopped'}
              </Badge>
              {advanced ? (
                <Badge variant="light" color="gray">
                  {game.consoleMode === 'rcon'
                    ? 'Live console'
                    : game.consoleMode === 'stdin'
                      ? 'Console'
                      : 'Read-only log'}
                </Badge>
              ) : null}
            </Group>
            <Text size="sm" c="dimmed">
              {game.templateId} · port {game.gamePort ?? '—'}
              {players?.online !== null && players?.online !== undefined
                ? ` · ${players.online}${players.estimated ? '?' : ''} playing`
                : ''}
            </Text>
          </Stack>
          {canOperate ? (
            <Group gap="xs">
              {running ? (
                <>
                  <Button
                    variant="default"
                    onClick={() => void runAction('restart')}
                    loading={action.isPending && action.variables?.action === 'restart'}
                    disabled={busy}
                  >
                    Restart
                  </Button>
                  <Button variant="default" onClick={() => setConfirmStop(true)} disabled={busy}>
                    Stop
                  </Button>
                </>
              ) : (
                <Button
                  onClick={() => void runAction('start')}
                  loading={action.isPending && action.variables?.action === 'start'}
                  disabled={busy}
                >
                  Start
                </Button>
              )}
              {canAdmin ? (
                <Button
                  color="red"
                  variant="subtle"
                  onClick={() => setConfirmDelete(true)}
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
                {game.name}
              </Text>
              <Button size="xs" variant="subtle" onClick={() => setActiveJob(null)}>
                Hide
              </Button>
            </Group>
            <JobProgress
              jobId={activeJob}
              onDone={() => {
                void detail.refetch();
                void queryClient.invalidateQueries({ queryKey: ['games'] });
              }}
            />
          </Card>
        ) : null}

        {!running ? (
          <Alert color="blue" title={`First start can take about 90 seconds`}>
            The server downloads the game and builds the world the first time. Start it and watch
            the console; the page updates by itself.
          </Alert>
        ) : null}

        <Tabs value={tab} onChange={setTab}>
          <Tabs.List>
            <Tabs.Tab value="overview">Overview</Tabs.Tab>
            <Tabs.Tab value="console">Console</Tabs.Tab>
            {game.configFiles.length > 0 ? <Tabs.Tab value="settings">Settings</Tabs.Tab> : null}
            <Tabs.Tab value="files">Files</Tabs.Tab>
            <Tabs.Tab value="backups">Backups</Tabs.Tab>
          </Tabs.List>

          <Tabs.Panel value="overview" pt="md">
            <Stack gap="md">
              <Card withBorder radius="md" padding="md">
                <Text fw={600} mb="xs">
                  Server
                </Text>
                <Table>
                  <Table.Tbody>
                    <Table.Tr>
                      <Table.Td c="dimmed">Status</Table.Td>
                      <Table.Td>{game.state}</Table.Td>
                    </Table.Tr>
                    <Table.Tr>
                      <Table.Td c="dimmed">Players</Table.Td>
                      <Table.Td>
                        {players?.online === null || players === null
                          ? (players?.unknownReason ?? 'Not known yet')
                          : `${players.online}${players.estimated ? ' (estimated)' : ''} of ${players.max ?? '?'}`}
                      </Table.Td>
                    </Table.Tr>
                    <Table.Tr>
                      <Table.Td c="dimmed">In use</Table.Td>
                      <Table.Td>
                        {game.usage
                          ? `${formatBytes(game.usage.memUsed)} of ${formatBytes(
                              game.usage.memLimit ?? game.limits.memoryMb * 1024 * 1024,
                            )}${game.usage.cpuPct === null ? '' : ` · ${game.usage.cpuPct}% CPU`}`
                          : game.state === 'running'
                            ? 'Measuring…'
                            : 'Nothing: the server is stopped'}
                      </Table.Td>
                    </Table.Tr>
                    {game.ports.map((port) => (
                      <Table.Tr key={port.name}>
                        <Table.Td c="dimmed">{port.name}</Table.Td>
                        <Table.Td>
                          {port.host === null
                            ? `${port.container}/${port.protocol} (console, this machine only)`
                            : `${port.host} → ${port.container}/${port.protocol}`}
                        </Table.Td>
                      </Table.Tr>
                    ))}
                    <Table.Tr>
                      <Table.Td c="dimmed">Data folder</Table.Td>
                      <Table.Td>
                        <Text size="sm" ff="monospace">
                          {game.dataTarget}
                        </Text>
                      </Table.Td>
                    </Table.Tr>
                  </Table.Tbody>
                </Table>
              </Card>

              <Card withBorder radius="md" padding="md">
                <Text fw={600} mb="xs">
                  Limits
                </Text>
                <Group align="flex-end" gap="md">
                  <NumberInput
                    label="Memory (MB)"
                    value={limitsMemory ?? undefined}
                    onChange={(value) => setLimitsMemory(typeof value === 'number' ? value : null)}
                    min={1024}
                    max={262144}
                    step={512}
                    disabled={!canOperate}
                  />
                  <NumberInput
                    label="CPU cores"
                    value={limitsCpus ?? undefined}
                    onChange={(value) => setLimitsCpus(typeof value === 'number' ? value : null)}
                    min={0.5}
                    max={64}
                    step={0.5}
                    disabled={!canOperate}
                  />
                  {canOperate ? (
                    <Button
                      variant="default"
                      onClick={() => (running ? setConfirmLimits(true) : void saveLimits())}
                      loading={setLimits.isPending}
                      disabled={
                        busy ||
                        limitsMemory === null ||
                        limitsCpus === null ||
                        (limitsMemory === game.limits.memoryMb && limitsCpus === game.limits.cpus)
                      }
                    >
                      Apply
                    </Button>
                  ) : null}
                </Group>
                <Text size="xs" c="dimmed" mt="xs">
                  The game is restarted to apply new limits. Its world is kept.
                </Text>
              </Card>
            </Stack>
          </Tabs.Panel>

          <Tabs.Panel value="console" pt="md">
            <Suspense fallback={<Loader aria-label="Loading console" />}>
              <GameConsole
                gameId={gameId}
                running={running}
                mode={game.consoleMode}
                readOnly={!canOperate || game.consoleMode === 'log'}
              />
            </Suspense>
          </Tabs.Panel>

          <Tabs.Panel value="settings" pt="md">
            {game.configFiles.length > 0 ? (
              <GameSettings gameId={gameId} readOnly={!canOperate} />
            ) : null}
          </Tabs.Panel>

          <Tabs.Panel value="files" pt="md">
            <GameFiles gameId={gameId} readOnly={!canOperate} />
          </Tabs.Panel>

          <Tabs.Panel value="backups" pt="md">
            <GameBackups
              game={game}
              canOperate={canOperate}
              canAdmin={canAdmin}
              onJob={setActiveJob}
            />
          </Tabs.Panel>
        </Tabs>
      </Stack>

      <Modal
        closeButtonProps={{ 'aria-label': 'Close' }}
        opened={confirmStop}
        onClose={() => setConfirmStop(false)}
        title={`Stop ${game.name}?`}
      >
        <Text size="sm">
          Sett asks the server to save the world and only then stops it. Players are disconnected.
        </Text>
        <Group justify="flex-end" mt="lg">
          <Button variant="default" onClick={() => setConfirmStop(false)}>
            Keep running
          </Button>
          <Button color="red" onClick={() => void runAction('stop')} loading={action.isPending}>
            Save and stop
          </Button>
        </Group>
      </Modal>

      <Modal
        closeButtonProps={{ 'aria-label': 'Close' }}
        opened={confirmLimits}
        onClose={() => setConfirmLimits(false)}
        title="Change limits while players are on?"
      >
        <Text size="sm">
          The server is recreated with the new limit, so everyone is disconnected and reconnects in
          a moment. The world is kept.
        </Text>
        <Group justify="flex-end" mt="lg">
          <Button variant="default" onClick={() => setConfirmLimits(false)}>
            Not now
          </Button>
          <Button onClick={() => void saveLimits()} loading={setLimits.isPending}>
            Change and restart
          </Button>
        </Group>
      </Modal>

      <Modal
        closeButtonProps={{ 'aria-label': 'Close' }}
        opened={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title={`Delete ${game.name}?`}
      >
        <Stack gap="sm">
          <Text size="sm">
            The server is stopped and removed. Type the server name exactly to confirm.
          </Text>
          <TextInput
            label="Server name"
            value={confirmText}
            onChange={(event) => setConfirmText(event.currentTarget.value)}
          />
          <Checkbox
            checked={deleteData}
            onChange={(event) => setDeleteData(event.currentTarget.checked)}
            label="Also remove the world and settings"
            description="Without this the data folder is kept where an administrator can find it."
          />
          {deleteData ? (
            <Checkbox
              checked={eraseData}
              onChange={(event) => setEraseData(event.currentTarget.checked)}
              color="red"
              label="Erase it permanently"
              description="Deletes the world and this server's backups for good. This cannot be undone."
            />
          ) : null}
        </Stack>
        <Group justify="flex-end" mt="lg">
          <Button variant="default" onClick={() => setConfirmDelete(false)}>
            Keep server
          </Button>
          <Button
            color="red"
            onClick={() => void doDelete()}
            loading={remove.isPending}
            disabled={confirmText !== game.name}
          >
            Delete {game.name}
          </Button>
        </Group>
      </Modal>
    </Shell>
  );
}

/** The agent's parsed document: entries in file order, comments and blanks kept. */
type DocumentLine =
  | { kind: 'comment'; text: string }
  | { kind: 'blank' }
  | { kind: 'entry'; key: string; value: string; raw: string }
  | { kind: 'other'; text: string };

type ConfigDocument = { format: 'properties'; lines: DocumentLine[] } | null;

/** Only the entry lines become editable fields; everything else stays on disk. */
function entriesOf(document: ConfigDocument): Array<{ key: string; value: string }> {
  if (!document) return [];
  return document.lines.flatMap((line) =>
    line.kind === 'entry' ? [{ key: line.key, value: line.value }] : [],
  );
}

function GameSettings({ gameId, readOnly }: { gameId: string; readOnly: boolean }) {
  const [path, setPath] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [raw, setRaw] = useState('');
  const [entries, setEntries] = useState<Array<{ key: string; value: string }>>([]);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let disposed = false;
    setLoading(true);
    apiGet<{ path: string; raw: string; document: ConfigDocument; truncated?: boolean }>(
      `/games/${gameId}/config`,
    )
      .then((config) => {
        if (disposed) return;
        if (config.truncated === true) {
          setError('This settings file is too large to edit here. Use the Files tab.');
          setLoading(false);
          return;
        }
        setPath(config.path);
        setRaw(config.raw);
        const list = entriesOf(config.document);
        setEntries(list);
        setDraft(Object.fromEntries(list.map((entry) => [entry.key, entry.value])));
        setLoading(false);
      })
      .catch((failure: unknown) => {
        if (disposed) return;
        setError(failure instanceof Error ? failure.message : 'The settings could not be read.');
        setLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [gameId]);

  function save(): void {
    if (saving) return;
    setError(null);
    setSaved(false);
    setSaving(true);
    apiPut<{ ok: boolean }>(`/games/${gameId}/config`, { path, values: draft })
      .then(async () => {
        const config = await apiGet<{ raw: string; document: ConfigDocument }>(
          `/games/${gameId}/config`,
        );
        setRaw(config.raw);
        const list = entriesOf(config.document);
        setEntries(list);
        setDraft(Object.fromEntries(list.map((entry) => [entry.key, entry.value])));
        setSaved(true);
      })
      .catch((failure: unknown) => {
        setError(failure instanceof Error ? failure.message : 'The settings could not be saved.');
      })
      .finally(() => setSaving(false));
  }

  if (loading) return <Loader role="status" aria-label="Loading settings" />;
  if (error && !path)
    return (
      <Alert color="red" title="The settings could not load">
        {error}
      </Alert>
    );

  return (
    <Stack gap="md">
      <Alert color="blue" title="Saved settings apply after a restart">
        The server reads {path} when it starts. Restart it after saving to use the new values.
      </Alert>
      {error ? <Alert color="red">{error}</Alert> : null}
      {saved ? (
        <Alert color="green">Saved. Comments and keys Sett does not know are kept.</Alert>
      ) : null}
      <Card withBorder radius="md" padding="md">
        <Stack gap="xs">
          {entries.length === 0 ? (
            <Text size="sm" c="dimmed">
              This file has no settings Sett can show as fields yet.
            </Text>
          ) : (
            entries.map(({ key, value }) => (
              <TextInput
                key={key}
                label={key}
                disabled={readOnly}
                value={draft[key] ?? value}
                onChange={(event) => {
                  // Read the field now: React nulls currentTarget once the
                  // handler returns, and the updater below runs later.
                  const value = event.currentTarget.value;
                  setDraft((current) => ({ ...current, [key]: value }));
                }}
              />
            ))
          )}
          {readOnly ? (
            <Text size="sm" c="dimmed">
              Read-only: your account can look at these settings, not change them.
            </Text>
          ) : (
            <Group justify="flex-end">
              <Button onClick={save} disabled={entries.length === 0} loading={saving}>
                Save settings
              </Button>
            </Group>
          )}
        </Stack>
      </Card>
      <Card withBorder radius="md" padding="md">
        <Text fw={600} mb="xs">
          The file as it is on disk
        </Text>
        <Box
          component="pre"
          style={{
            margin: 0,
            maxHeight: 320,
            overflow: 'auto',
            fontSize: 12,
            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
          }}
        >
          {raw}
        </Box>
      </Card>
    </Stack>
  );
}

type OpenFile = {
  path: string;
  content: string;
  binary: boolean;
  /** The server stopped reading before the end: what is shown is not the whole file. */
  truncated: boolean;
  size: number;
};

function joinPath(base: string, name: string): string {
  return base === '' ? name : `${base}/${name}`;
}

/**
 * The game's data folder, shown like a file manager people already use:
 * breadcrumbs, upload (button or drop), row menus, and a confirmation before
 * anything is deleted.
 */
function GameFiles({ gameId, readOnly }: { gameId: string; readOnly: boolean }) {
  const [path, setPath] = useState('');
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState<OpenFile | null>(null);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState<{ name: string; pct: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [folderModal, setFolderModal] = useState(false);
  const [folderName, setFolderName] = useState('');
  const [renameTarget, setRenameTarget] = useState<FileEntry | null>(null);
  const [renameName, setRenameName] = useState('');
  const [pendingDelete, setPendingDelete] = useState<FileEntry | null>(null);

  function refresh(nextPath: string): void {
    setLoading(true);
    setError(null);
    apiGet<{ path: string; entries: FileEntry[] }>(
      `/games/${gameId}/files?path=${encodeURIComponent(nextPath)}`,
    )
      .then((result) => {
        setEntries(
          [...result.entries].sort((a, b) =>
            a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1,
          ),
        );
        setPath(nextPath);
        setLoading(false);
      })
      .catch((failure: unknown) => {
        setError(failure instanceof Error ? failure.message : 'The folder could not be read.');
        setLoading(false);
      });
  }

  useEffect(() => refresh(''), [gameId]);

  function openFile(entry: FileEntry): void {
    const target = joinPath(path, entry.name);
    apiGet<{ content: string; binary: boolean; truncated: boolean; size: number }>(
      `/games/${gameId}/files/content?path=${encodeURIComponent(target)}`,
    )
      .then((file) =>
        setOpen({
          path: target,
          content: file.content,
          binary: file.binary,
          truncated: file.truncated === true,
          size: file.size,
        }),
      )
      .catch((failure: unknown) =>
        setError(failure instanceof Error ? failure.message : 'The file could not be read.'),
      );
  }

  function saveOpen(): void {
    // A truncated file holds only its first part; saving would cut the rest away.
    if (!open || open.truncated || saving) return;
    setSaving(true);
    apiPut(`/games/${gameId}/files/content`, {
      path: open.path,
      content: open.content,
      createBackup: true,
    })
      .then(() => {
        setNotice(`Saved ${open.path}. The previous version was kept beside it.`);
        setOpen(null);
      })
      .catch((failure: unknown) =>
        setError(failure instanceof Error ? failure.message : 'The file could not be saved.'),
      )
      .finally(() => setSaving(false));
  }

  function removeEntry(entry: FileEntry): void {
    const target = joinPath(path, entry.name);
    setPendingDelete(null);
    apiPost(`/games/${gameId}/files`, { op: 'delete', path: target })
      .then(() => {
        setNotice(`Deleted ${entry.name}.`);
        refresh(path);
      })
      .catch((failure: unknown) =>
        setError(failure instanceof Error ? failure.message : 'That could not be deleted.'),
      );
  }

  function makeFolder(): void {
    const name = folderName.trim();
    if (!name) return;
    apiPost(`/games/${gameId}/files`, { op: 'mkdir', path: joinPath(path, name) })
      .then(() => {
        setFolderName('');
        setFolderModal(false);
        refresh(path);
      })
      .catch((failure: unknown) =>
        setError(failure instanceof Error ? failure.message : 'That folder could not be made.'),
      );
  }

  function renameEntry(): void {
    if (!renameTarget) return;
    const name = renameName.trim();
    if (!name || name === renameTarget.name) {
      setRenameTarget(null);
      return;
    }
    apiPost(`/games/${gameId}/files`, {
      op: 'rename',
      path: joinPath(path, renameTarget.name),
      to: joinPath(path, name),
    })
      .then(() => {
        setRenameTarget(null);
        refresh(path);
      })
      .catch((failure: unknown) =>
        setError(failure instanceof Error ? failure.message : 'That could not be renamed.'),
      );
  }

  async function upload(file: File): Promise<void> {
    const target = joinPath(path, file.name);
    setError(null);
    setUploading({ name: file.name, pct: 0 });
    try {
      await new Promise<void>((resolve, reject) => {
        const request = new XMLHttpRequest();
        request.open(
          'POST',
          `/api/v1/games/${gameId}/files/upload?path=${encodeURIComponent(target)}`,
        );
        request.setRequestHeader('content-type', 'application/octet-stream');
        request.setRequestHeader('x-sett-csrf', '1');
        request.upload.onprogress = (event) => {
          if (event.lengthComputable) {
            setUploading({ name: file.name, pct: Math.round((event.loaded / event.total) * 100) });
          }
        };
        request.onload = () => {
          if (request.status >= 200 && request.status < 300) return resolve();
          let message = 'The file could not be uploaded.';
          try {
            message =
              (JSON.parse(request.responseText) as { error?: { message?: string } }).error
                ?.message ?? message;
          } catch {
            // keep the plain sentence
          }
          reject(new Error(message));
        };
        request.onerror = () => reject(new Error('The file could not be uploaded.'));
        request.onabort = () => reject(new Error('The upload was stopped.'));
        request.send(file);
      });
      setNotice(`Uploaded ${file.name}.`);
      refresh(path);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The file could not be uploaded.');
    } finally {
      setUploading(null);
    }
  }

  const segments = path.split('/').filter(Boolean);
  const editable = open !== null && !open.binary && !open.truncated && !readOnly;
  const downloadPath = (target: string): string =>
    `/api/v1/games/${gameId}/files/download?path=${encodeURIComponent(target)}`;
  const downloadUrl = (name: string): string => downloadPath(joinPath(path, name));

  return (
    <Stack gap="md">
      {error ? (
        <Alert color="red" title="That did not work" withCloseButton onClose={() => setError(null)}>
          {error}
        </Alert>
      ) : null}
      {notice ? (
        <Alert color="green" withCloseButton onClose={() => setNotice(null)}>
          {notice}
        </Alert>
      ) : null}

      <Card
        withBorder
        radius="md"
        padding="md"
        onDragOver={(event) => {
          if (readOnly) return;
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          if (readOnly) return;
          event.preventDefault();
          setDragging(false);
          const file = event.dataTransfer.files[0];
          if (file) void upload(file);
        }}
        style={
          dragging
            ? { outline: '2px dashed var(--mantine-primary-color-filled)', outlineOffset: -6 }
            : undefined
        }
      >
        <Group justify="space-between" mb="sm" wrap="wrap" gap="xs">
          <Breadcrumbs>
            <Button variant="subtle" size="compact-xs" onClick={() => refresh('')}>
              Data folder
            </Button>
            {segments.map((segment, index) => (
              <Button
                key={segments.slice(0, index + 1).join('/')}
                variant="subtle"
                size="compact-xs"
                onClick={() => refresh(segments.slice(0, index + 1).join('/'))}
              >
                {segment}
              </Button>
            ))}
          </Breadcrumbs>
          <Group gap="xs">
            <Tooltip label="Read this folder again">
              <ActionIcon
                variant="default"
                aria-label="Refresh this folder"
                onClick={() => refresh(path)}
              >
                <IconRefresh size={16} />
              </ActionIcon>
            </Tooltip>
            {readOnly ? (
              <Text size="sm" c="dimmed">
                Read-only: your account can look, not change.
              </Text>
            ) : (
              <>
                <Button
                  variant="default"
                  size="compact-sm"
                  leftSection={<IconFolderPlus size={16} />}
                  onClick={() => setFolderModal(true)}
                >
                  New folder
                </Button>
                <FileButton
                  onChange={(file) => {
                    if (file) void upload(file);
                  }}
                >
                  {(props) => (
                    <Button
                      {...props}
                      size="compact-sm"
                      leftSection={<IconUpload size={16} />}
                      loading={uploading !== null}
                    >
                      Upload
                    </Button>
                  )}
                </FileButton>
              </>
            )}
          </Group>
        </Group>

        {uploading ? (
          <Progress
            value={uploading.pct}
            striped
            animated
            mb="sm"
            aria-label={`Uploading ${uploading.name}`}
          />
        ) : null}

        {loading ? (
          <Group justify="center" py="xl">
            <Loader role="status" size="sm" aria-label="Loading the folder" />
          </Group>
        ) : entries.length === 0 ? (
          <Stack align="center" gap={4} py="xl">
            <IconFolder size={32} opacity={0.4} />
            <Text size="sm" c="dimmed">
              This folder is empty.
            </Text>
            {readOnly ? null : (
              <Text size="xs" c="dimmed">
                Drop a file here, or use Upload.
              </Text>
            )}
          </Stack>
        ) : (
          <Table.ScrollContainer minWidth={560}>
            <Table highlightOnHover verticalSpacing="xs">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Name</Table.Th>
                  <Table.Th>Size</Table.Th>
                  <Table.Th>Changed</Table.Th>
                  <Table.Th>
                    <VisuallyHidden>Actions</VisuallyHidden>
                  </Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {entries.map((entry) => (
                  <Table.Tr key={entry.name}>
                    <Table.Td>
                      <Button
                        size="compact-sm"
                        variant="subtle"
                        leftSection={
                          entry.type === 'dir' ? <IconFolder size={16} /> : <IconFile size={16} />
                        }
                        onClick={() =>
                          entry.type === 'dir'
                            ? refresh(joinPath(path, entry.name))
                            : entry.type === 'file'
                              ? openFile(entry)
                              : undefined
                        }
                        disabled={entry.type !== 'dir' && entry.type !== 'file'}
                      >
                        {entry.name}
                      </Button>
                    </Table.Td>
                    <Table.Td>
                      <Text size="xs" c="dimmed">
                        {entry.type === 'dir' ? 'Folder' : formatBytes(entry.size)}
                      </Text>
                    </Table.Td>
                    <Table.Td>
                      <Text size="xs" c="dimmed">
                        {entry.mtime > 0 ? formatWhen(entry.mtime) : '—'}
                      </Text>
                    </Table.Td>
                    <Table.Td>
                      <Group justify="flex-end">
                        <Menu position="bottom-end" withArrow>
                          <Menu.Target>
                            <ActionIcon variant="subtle" aria-label={`Actions for ${entry.name}`}>
                              <IconDots size={16} />
                            </ActionIcon>
                          </Menu.Target>
                          <Menu.Dropdown>
                            {entry.type === 'dir' ? (
                              <Menu.Item
                                leftSection={<IconFolder size={14} />}
                                onClick={() => refresh(joinPath(path, entry.name))}
                              >
                                Open
                              </Menu.Item>
                            ) : null}
                            {entry.type === 'file' ? (
                              <>
                                <Menu.Item
                                  leftSection={<IconEye size={14} />}
                                  onClick={() => openFile(entry)}
                                >
                                  Open
                                </Menu.Item>
                                <Menu.Item
                                  leftSection={<IconDownload size={14} />}
                                  component="a"
                                  href={downloadUrl(entry.name)}
                                >
                                  Download
                                </Menu.Item>
                              </>
                            ) : null}
                            {readOnly ? null : (
                              <>
                                <Menu.Divider />
                                <Menu.Item
                                  leftSection={<IconPencil size={14} />}
                                  onClick={() => {
                                    setRenameTarget(entry);
                                    setRenameName(entry.name);
                                  }}
                                >
                                  Rename
                                </Menu.Item>
                                <Menu.Item
                                  color="red"
                                  leftSection={<IconTrash size={14} />}
                                  onClick={() => setPendingDelete(entry)}
                                >
                                  Delete
                                </Menu.Item>
                              </>
                            )}
                          </Menu.Dropdown>
                        </Menu>
                      </Group>
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        )}
      </Card>

      <Modal
        closeButtonProps={{ 'aria-label': 'Close' }}
        opened={open !== null}
        onClose={() => setOpen(null)}
        title={open?.path ?? 'File'}
        size="xl"
      >
        {open ? (
          open.binary ? (
            <Stack gap="sm">
              <Text size="sm">
                This is a binary file ({formatBytes(open.size)}), so Sett will not show it as text.
              </Text>
              <Group justify="flex-end">
                <Button variant="default" onClick={() => setOpen(null)}>
                  Close
                </Button>
                <Button
                  component="a"
                  href={downloadPath(open.path)}
                  leftSection={<IconDownload size={16} />}
                >
                  Download
                </Button>
              </Group>
            </Stack>
          ) : (
            <Stack gap="sm">
              {open.truncated ? (
                <Alert color="yellow" title="Only the first part of this file is shown">
                  Sett stopped reading at {formatBytes(open.content.length)} of{' '}
                  {formatBytes(open.size)}. Saving now would replace the whole file with the part
                  shown, so saving is turned off for this file.
                </Alert>
              ) : null}
              <Box
                component="textarea"
                value={open.content}
                readOnly={!editable}
                aria-readonly={!editable}
                aria-label={`Contents of ${open.path}`}
                onChange={(event: React.ChangeEvent<HTMLTextAreaElement>) =>
                  setOpen({ ...open, content: event.currentTarget.value })
                }
                spellCheck={false}
                style={{
                  width: '100%',
                  minHeight: 420,
                  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                  fontSize: 12,
                  padding: 8,
                  // Without these the browser's white field meets the theme's
                  // light text in dark mode: light grey on white.
                  background: 'var(--mantine-color-body)',
                  color: 'var(--mantine-color-text)',
                  border: '1px solid var(--mantine-color-default-border)',
                  borderRadius: 8,
                }}
              />
              <Group justify="flex-end">
                <Button variant="default" onClick={() => setOpen(null)}>
                  {editable ? 'Cancel' : 'Close'}
                </Button>
                {editable ? (
                  <Button onClick={saveOpen} loading={saving}>
                    Save (keeps a copy)
                  </Button>
                ) : null}
              </Group>
            </Stack>
          )
        ) : null}
      </Modal>

      <Modal
        closeButtonProps={{ 'aria-label': 'Close' }}
        opened={folderModal}
        onClose={() => setFolderModal(false)}
        title="New folder"
        size="sm"
      >
        <Stack gap="sm">
          <TextInput
            label="Folder name"
            placeholder="worlds"
            value={folderName}
            onChange={(event) => setFolderName(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') makeFolder();
            }}
            autoFocus
          />
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setFolderModal(false)}>
              Cancel
            </Button>
            <Button onClick={makeFolder} disabled={!folderName.trim()}>
              Make folder
            </Button>
          </Group>
        </Stack>
      </Modal>

      <Modal
        closeButtonProps={{ 'aria-label': 'Close' }}
        opened={renameTarget !== null}
        onClose={() => setRenameTarget(null)}
        title={`Rename ${renameTarget?.name ?? ''}`}
        size="sm"
      >
        <Stack gap="sm">
          <TextInput
            label="New name"
            value={renameName}
            onChange={(event) => setRenameName(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') renameEntry();
            }}
            autoFocus
          />
          <Text size="xs" c="dimmed">
            The name cannot contain a slash. Nothing is overwritten: a name that already exists is
            refused.
          </Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setRenameTarget(null)}>
              Cancel
            </Button>
            <Button onClick={renameEntry} disabled={!renameName.trim()}>
              Rename
            </Button>
          </Group>
        </Stack>
      </Modal>

      <Modal
        closeButtonProps={{ 'aria-label': 'Close' }}
        opened={pendingDelete !== null}
        onClose={() => setPendingDelete(null)}
        title={`Delete ${pendingDelete?.name ?? ''}?`}
        size="sm"
      >
        <Stack gap="sm">
          <Text size="sm">
            “{pendingDelete?.name}” will be removed from the server’s data folder. This cannot be
            undone from here; a world file deleted this way is gone unless you have a backup.
          </Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setPendingDelete(null)}>
              Keep it
            </Button>
            <Button
              color="red"
              onClick={() => pendingDelete !== null && removeEntry(pendingDelete)}
            >
              Delete
            </Button>
          </Group>
        </Stack>
      </Modal>
    </Stack>
  );
}
