import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  Card,
  Group,
  Menu,
  Modal,
  PasswordInput,
  Select,
  Stack,
  Switch,
  Table,
  Text,
  TextInput,
  Tooltip,
  VisuallyHidden,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconDots, IconPencil, IconSend, IconTrash } from '@tabler/icons-react';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';

import type { CreateNotificationRequest, Notification, NotificationKind } from '@sett/shared';

import {
  useChangePassword,
  useCreateNotification,
  useDeleteNotification,
  useMe,
  useNotifications,
  useSetupStatus,
  useTestNotification,
  useUpdateNotification,
} from '../api/queries';
import { Shell } from '../components/Shell';
import { TableSkeleton } from '../components/TableSkeleton';
import { useAdvanced } from '../advanced';

type Field = {
  key: string;
  label: string;
  secret?: boolean;
  required?: boolean;
  placeholder?: string;
};

/** The fields of each channel kind; the server validates the same set. */
const FIELDS: Record<NotificationKind, Field[]> = {
  ntfy: [
    {
      key: 'url',
      label: 'Topic URL',
      secret: true,
      required: true,
      placeholder: 'https://ntfy.sh/my-sett-topic',
    },
  ],
  discord: [
    {
      key: 'url',
      label: 'Webhook URL',
      secret: true,
      required: true,
      placeholder: 'https://discord.com/api/webhooks/…',
    },
  ],
  slack: [
    {
      key: 'url',
      label: 'Webhook URL',
      secret: true,
      required: true,
      placeholder: 'https://hooks.slack.com/services/…',
    },
  ],
  webhook: [
    {
      key: 'url',
      label: 'URL',
      secret: true,
      required: true,
      placeholder: 'https://example.lan/hooks/sett',
    },
  ],
  smtp: [
    { key: 'host', label: 'Mail server', required: true, placeholder: 'smtp.example.lan' },
    { key: 'port', label: 'Port', placeholder: '587' },
    { key: 'from', label: 'From address', required: true, placeholder: 'sett@example.lan' },
    { key: 'to', label: 'To address', required: true, placeholder: 'you@example.lan' },
    { key: 'user', label: 'User name' },
    { key: 'pass', label: 'Password', secret: true },
  ],
  apprise: [
    {
      key: 'url',
      label: 'Apprise URL',
      secret: true,
      required: true,
      placeholder: 'http://apprise:8000/notify/sett',
    },
  ],
  telegram: [
    {
      key: 'botToken',
      label: 'Bot token',
      secret: true,
      required: true,
      placeholder: '123456:ABC…',
    },
    { key: 'chatId', label: 'Chat id', required: true, placeholder: '-1001234567890' },
  ],
};

const KIND_LABEL: Record<NotificationKind, string> = {
  ntfy: 'ntfy',
  discord: 'Discord',
  slack: 'Slack',
  webhook: 'Webhook',
  smtp: 'Email (SMTP)',
  apprise: 'Apprise',
  telegram: 'Telegram',
};

type Draft = {
  name: string;
  kind: NotificationKind;
  config: Record<string, string>;
  enabled: boolean;
};

const EMPTY: Draft = { name: '', kind: 'ntfy', config: {}, enabled: true };

export function Settings() {
  const navigate = useNavigate();
  const setup = useSetupStatus();
  const me = useMe();
  const channels = useNotifications();
  const create = useCreateNotification();
  const update = useUpdateNotification();
  const remove = useDeleteNotification();
  const test = useTestNotification();
  const [modal, setModal] = useState(false);
  const [editing, setEditing] = useState<Notification | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [pendingDelete, setPendingDelete] = useState<Notification | null>(null);
  const [testing, setTesting] = useState<string | null>(null);
  const changePassword = useChangePassword();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [againPassword, setAgainPassword] = useState('');

  function savePassword(): void {
    if (newPassword !== againPassword) {
      notifications.show({
        color: 'red',
        title: 'The two passwords are not the same',
        message: 'Type the new password once more.',
      });
      return;
    }
    changePassword.mutate(
      { currentPassword, newPassword },
      {
        onSuccess: () => {
          setCurrentPassword('');
          setNewPassword('');
          setAgainPassword('');
          notifications.show({
            color: 'green',
            title: 'Password changed',
            message: 'Every other signed-in session was signed out.',
          });
        },
        onError: (error) =>
          notifications.show({
            color: 'red',
            title: 'The password was not changed',
            message: error instanceof Error ? error.message : 'Try again.',
          }),
      },
    );
  }

  useEffect(() => {
    if (setup.data?.needsAdmin) {
      void navigate({ to: '/setup' });
      return;
    }
    if (me.isError) void navigate({ to: '/login' });
  }, [setup.data?.needsAdmin, me.isError, navigate]);

  const canAdmin = me.data?.permissions.canAdmin ?? false;
  const { advanced, setAdvanced } = useAdvanced();

  function open(channel: Notification | null): void {
    setEditing(channel);
    setDraft(
      channel
        ? {
            name: channel.name,
            kind: channel.kind,
            config: { ...channel.config },
            enabled: channel.enabled,
          }
        : EMPTY,
    );
    setModal(true);
  }

  function save(): void {
    const input: CreateNotificationRequest = {
      name: draft.name.trim(),
      kind: draft.kind,
      config: draft.config,
      enabled: draft.enabled,
    };
    const done = (): void => setModal(false);
    const failed = (error: unknown): void => {
      notifications.show({
        color: 'red',
        title: 'That channel was not saved',
        message: error instanceof Error ? error.message : 'Sett could not save it.',
      });
    };
    if (editing) {
      update.mutate(
        {
          id: editing.id,
          input: { name: input.name, config: input.config, enabled: input.enabled },
        },
        { onSuccess: done, onError: failed },
      );
    } else {
      create.mutate(input, { onSuccess: done, onError: failed });
    }
  }

  async function runTest(channel: Notification): Promise<void> {
    setTesting(channel.id);
    try {
      const result = await test.mutateAsync(channel.id);
      notifications.show({
        color: result.ok ? 'green' : 'red',
        title: result.ok ? `${channel.name} works` : `${channel.name} did not answer`,
        message: result.ok
          ? `The test message arrived after ${result.attempts} attempt${result.attempts === 1 ? '' : 's'}.`
          : (result.error ?? 'The service did not answer.'),
      });
    } catch (error) {
      notifications.show({
        color: 'red',
        title: 'The test could not run',
        message: error instanceof Error ? error.message : 'Sett could not reach it.',
      });
    } finally {
      setTesting(null);
    }
  }

  const fields = FIELDS[draft.kind] ?? [];

  return (
    <Shell>
      <Stack gap="lg">
        <div>
          <h1 className="sett-page-title">Settings</h1>
        </div>

        <Card withBorder radius="md" padding="md">
          <Text fw={600}>Your password</Text>
          <Text size="xs" c="dimmed" mb="sm">
            Changing it signs out every other session but this one.
          </Text>
          <Stack gap="sm" maw={440}>
            <PasswordInput
              label="Current password"
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.currentTarget.value)}
              autoComplete="current-password"
            />
            <PasswordInput
              label="New password"
              description="At least 10 characters."
              value={newPassword}
              onChange={(event) => setNewPassword(event.currentTarget.value)}
              autoComplete="new-password"
            />
            <PasswordInput
              label="New password again"
              value={againPassword}
              onChange={(event) => setAgainPassword(event.currentTarget.value)}
              autoComplete="new-password"
              error={
                againPassword !== '' && againPassword !== newPassword
                  ? 'The two passwords are not the same.'
                  : undefined
              }
            />
            <Group>
              <Button
                onClick={savePassword}
                loading={changePassword.isPending}
                disabled={
                  !currentPassword || newPassword.length < 10 || newPassword !== againPassword
                }
              >
                Change password
              </Button>
            </Group>
          </Stack>
        </Card>

        <Card withBorder radius="md" padding="md">
          <Switch
            label="Show advanced details"
            description="Compose files, image names and digests, container ids and the in-app shell. This changes what you see, never what you are allowed to do."
            checked={advanced}
            onChange={(event) => setAdvanced(event.currentTarget.checked)}
          />
        </Card>

        <Card withBorder radius="md" padding="md">
          <Group justify="space-between" mb="sm">
            <div>
              <Text fw={600}>Notification channels</Text>
              <Text size="xs" c="dimmed">
                Alerts and monitor changes are sent to every enabled channel. Secrets are stored
                encrypted and are never shown again.
              </Text>
            </div>
            {canAdmin ? <Button onClick={() => open(null)}>Add channel</Button> : null}
          </Group>

          {channels.isLoading ? (
            <TableSkeleton rows={3} columns={4} />
          ) : channels.data && channels.data.length > 0 ? (
            <Table.ScrollContainer minWidth={560}>
              <Table highlightOnHover verticalSpacing="sm">
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Name</Table.Th>
                    <Table.Th>Kind</Table.Th>
                    <Table.Th>On</Table.Th>
                    <Table.Th>
                      <VisuallyHidden>Actions</VisuallyHidden>
                    </Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {channels.data.map((channel) => (
                    <Table.Tr key={channel.id}>
                      <Table.Td>{channel.name}</Table.Td>
                      <Table.Td>
                        <Badge variant="light" color="gray">
                          {KIND_LABEL[channel.kind]}
                        </Badge>
                      </Table.Td>
                      <Table.Td>
                        <Switch
                          checked={channel.enabled}
                          aria-label={`Enable ${channel.name}`}
                          disabled={!canAdmin}
                          onChange={(event) => {
                            update.mutate({
                              id: channel.id,
                              input: { enabled: event.currentTarget.checked },
                            });
                          }}
                        />
                      </Table.Td>
                      <Table.Td>
                        <Group justify="flex-end" gap="xs">
                          <Tooltip label="Send a test message">
                            <ActionIcon
                              variant="subtle"
                              aria-label={`Test ${channel.name}`}
                              loading={testing === channel.id}
                              onClick={() => void runTest(channel)}
                            >
                              <IconSend size={16} />
                            </ActionIcon>
                          </Tooltip>
                          <Menu position="bottom-end" withArrow>
                            <Menu.Target>
                              <ActionIcon
                                variant="subtle"
                                aria-label={`Actions for ${channel.name}`}
                              >
                                <IconDots size={16} />
                              </ActionIcon>
                            </Menu.Target>
                            <Menu.Dropdown>
                              <Menu.Item
                                leftSection={<IconPencil size={14} />}
                                onClick={() => open(channel)}
                              >
                                Edit
                              </Menu.Item>
                              <Menu.Item
                                color="red"
                                leftSection={<IconTrash size={14} />}
                                onClick={() => setPendingDelete(channel)}
                              >
                                Delete
                              </Menu.Item>
                            </Menu.Dropdown>
                          </Menu>
                        </Group>
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </Table.ScrollContainer>
          ) : (
            <Alert color="blue" title="No channels yet">
              Add ntfy, Discord, Slack, email, a webhook or Apprise, and Sett will tell you when
              something needs attention.
            </Alert>
          )}
        </Card>
      </Stack>

      <Modal
        closeButtonProps={{ 'aria-label': 'Close' }}
        opened={modal}
        onClose={() => setModal(false)}
        title={editing ? `Edit ${editing.name}` : 'Add a notification channel'}
      >
        <Stack gap="sm">
          <TextInput
            label="Name"
            placeholder="Phone alerts"
            value={draft.name}
            onChange={(event) => setDraft({ ...draft, name: event.currentTarget.value })}
            required
          />
          <Select
            label="Kind"
            data={Object.entries(KIND_LABEL).map(([value, label]) => ({ value, label }))}
            value={draft.kind}
            disabled={editing !== null}
            onChange={(value) => {
              if (!value) return;
              setDraft({ ...draft, kind: value as NotificationKind, config: {} });
            }}
          />
          {fields.map((field) => (
            <TextInput
              key={field.key}
              label={field.label}
              placeholder={field.placeholder}
              required={field.required}
              type={field.secret ? 'password' : 'text'}
              value={draft.config[field.key] ?? ''}
              onChange={(event) =>
                setDraft({
                  ...draft,
                  config: { ...draft.config, [field.key]: event.currentTarget.value },
                })
              }
            />
          ))}
          {editing ? (
            <Text size="xs" c="dimmed">
              A value shown as dots is kept as it is. Type over it to change it.
            </Text>
          ) : null}
          <Switch
            label="On"
            checked={draft.enabled}
            onChange={(event) => setDraft({ ...draft, enabled: event.currentTarget.checked })}
          />
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setModal(false)}>
              Cancel
            </Button>
            <Button
              onClick={save}
              loading={create.isPending || update.isPending}
              disabled={!draft.name.trim()}
            >
              {editing ? 'Save changes' : 'Add channel'}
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
          <Text size="sm">Sett stops sending to this channel. Nothing else changes.</Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setPendingDelete(null)}>
              Keep it
            </Button>
            <Button
              color="red"
              onClick={() => {
                if (!pendingDelete) return;
                remove.mutate(pendingDelete.id, { onSuccess: () => setPendingDelete(null) });
              }}
            >
              Delete
            </Button>
          </Group>
        </Stack>
      </Modal>
    </Shell>
  );
}
