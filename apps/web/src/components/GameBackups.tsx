import {
  Alert,
  Button,
  Group,
  Modal,
  NumberInput,
  Select,
  Stack,
  Switch,
  Table,
  Text,
  Title,
  VisuallyHidden,
} from '@mantine/core';
import { useState, useEffect } from 'react';

import type { GameDetail } from '@hearth/shared';

import { formatBytes } from '../format';
import { ApiError } from '../api/client';
import {
  useCreateGameBackup,
  useDeleteGameBackup,
  useRestoreGameBackup,
  useSetGameBackupSettings,
} from '../api/queries';

function when(ms: number): string {
  return new Date(ms).toLocaleString();
}

/**
 * Backups of one game: make one now, keep a daily one, and put an old one
 * back. The old folder is kept on restore, so this screen can honestly say
 * that nothing is thrown away.
 */
export function GameBackups({
  game,
  canOperate,
  canAdmin,
  onJob,
}: {
  game: GameDetail;
  canOperate: boolean;
  canAdmin: boolean;
  onJob: (jobId: string) => void;
}) {
  const create = useCreateGameBackup(game.id);
  const restore = useRestoreGameBackup(game.id);
  const remove = useDeleteGameBackup(game.id);
  const settings = useSetGameBackupSettings(game.id);
  const [restoreId, setRestoreId] = useState<string | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [keep, setKeep] = useState<number | string>(game.backupKeep);
  useEffect(() => {
    setKeep(game.backupKeep);
  }, [game.backupKeep]);

  const failure = (caught: unknown): string =>
    caught instanceof ApiError || caught instanceof Error
      ? caught.message
      : 'Something went wrong. Try again.';

  const hours = Array.from({ length: 24 }, (_, hour) => ({
    value: String(hour),
    label: `${String(hour).padStart(2, '0')}:00`,
  }));

  return (
    <Stack gap="lg">
      {error && (
        <Alert color="red" title="That did not work">
          {error}
        </Alert>
      )}

      <Group justify="space-between">
        <div>
          <Title order={3}>Backups</Title>
          <Text size="sm" c="dimmed">
            A copy of the server’s data folder, kept outside it. Restoring keeps the old folder too.
          </Text>
        </div>
        <Button
          loading={create.isPending}
          disabled={!canOperate}
          onClick={() => {
            setError(null);
            create.mutate(undefined, {
              onError: (caught) => setError(failure(caught)),
            });
          }}
        >
          Back up now
        </Button>
      </Group>

      <Group align="flex-end" gap="lg">
        <Switch
          label="Back up every day"
          checked={game.autoBackup}
          disabled={!canOperate}
          onChange={(event) => {
            setError(null);
            settings.mutate(
              { autoBackup: event.currentTarget.checked },
              { onError: (caught) => setError(failure(caught)) },
            );
          }}
        />
        <Select
          label="At"
          data={hours}
          value={String(game.backupHour)}
          w={100}
          disabled={!canOperate}
          onChange={(value) => {
            if (value === null) return;
            settings.mutate({ backupHour: Number(value) });
          }}
        />
        <NumberInput
          label="How many to keep"
          min={1}
          max={20}
          w={140}
          value={keep}
          disabled={!canOperate}
          onChange={setKeep}
          onBlur={() => {
            // Commit once, on leaving the field: each keystroke would
            // otherwise send "1" on the way to "12" and shrink retention.
            const value = typeof keep === 'number' ? keep : Number(keep);
            if (!Number.isInteger(value) || value < 1 || value > 20) {
              setKeep(game.backupKeep);
              return;
            }
            if (value !== game.backupKeep) settings.mutate({ backupKeep: value });
          }}
        />
      </Group>

      {game.backups.length === 0 ? (
        <Text c="dimmed">No backups yet. “Back up now” makes the first one.</Text>
      ) : (
        <Table>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>When</Table.Th>
              <Table.Th>Size</Table.Th>
              <Table.Th>Why</Table.Th>
              <Table.Th>
                <VisuallyHidden>Actions</VisuallyHidden>
              </Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {[...game.backups]
              .sort((a, b) => b.createdAt - a.createdAt)
              .map((backup) => (
                <Table.Tr key={backup.id}>
                  <Table.Td>{when(backup.createdAt)}</Table.Td>
                  <Table.Td>{formatBytes(backup.bytes)}</Table.Td>
                  <Table.Td>{backup.reason === 'scheduled' ? 'Daily' : 'Manual'}</Table.Td>
                  <Table.Td>
                    <Group gap="xs" justify="flex-end">
                      {canAdmin ? (
                        <>
                          <Button size="xs" variant="light" onClick={() => setRestoreId(backup.id)}>
                            Restore
                          </Button>
                          <Button
                            size="xs"
                            color="red"
                            variant="subtle"
                            onClick={() => setDeleteId(backup.id)}
                          >
                            Delete
                          </Button>
                        </>
                      ) : null}
                    </Group>
                  </Table.Td>
                </Table.Tr>
              ))}
          </Table.Tbody>
        </Table>
      )}

      <Modal
        closeButtonProps={{ 'aria-label': 'Close' }}
        opened={restoreId !== null}
        onClose={() => setRestoreId(null)}
        title="Restore this backup?"
      >
        <Stack>
          <Text>
            The server is stopped, the backup is unpacked, and the server starts again. The current
            data folder is kept beside it as <code>data.pre-restore-…</code>, so nothing is lost if
            this is the wrong backup.
          </Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setRestoreId(null)}>
              Cancel
            </Button>
            <Button
              color="orange"
              variant="light"
              loading={restore.isPending}
              onClick={() => {
                if (!restoreId) return;
                setError(null);
                restore.mutate(restoreId, {
                  onSuccess: (result) => {
                    onJob(result.jobId);
                    setRestoreId(null);
                  },
                  onError: (caught) => {
                    setError(failure(caught));
                    setRestoreId(null);
                  },
                });
              }}
            >
              Restore
            </Button>
          </Group>
        </Stack>
      </Modal>

      <Modal
        closeButtonProps={{ 'aria-label': 'Close' }}
        opened={deleteId !== null}
        onClose={() => setDeleteId(null)}
        title="Delete this backup?"
      >
        <Stack>
          <Text>This removes the archive. It cannot be undone.</Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setDeleteId(null)}>
              Cancel
            </Button>
            <Button
              color="red"
              loading={remove.isPending}
              onClick={() => {
                if (!deleteId) return;
                remove.mutate(deleteId, {
                  onSuccess: () => setDeleteId(null),
                  onError: (caught) => {
                    setError(failure(caught));
                    setDeleteId(null);
                  },
                });
              }}
            >
              Delete
            </Button>
          </Group>
        </Stack>
      </Modal>
    </Stack>
  );
}
