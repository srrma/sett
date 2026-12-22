import {
  ActionIcon,
  Badge,
  Button,
  Card,
  Group,
  Progress,
  Stack,
  Text,
  ThemeIcon,
} from '@mantine/core';
import { IconCheck, IconCircle, IconX } from '@tabler/icons-react';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';

import { useApps, useGames, useHosts, useMe, useNotifications } from '../api/queries';

const KEY = 'hearth.getting-started.dismissed';

type Step = {
  id: string;
  label: string;
  hint: string;
  done: boolean;
  to: string;
};

/**
 * Onboarding without a tour: each step is a real state of the machine, checked
 * from the same data the pages use. A step disappears when it is done, and the
 * card goes away once every step is, or when it is dismissed.
 */
export function GettingStarted() {
  const navigate = useNavigate();
  const me = useMe();
  const hosts = useHosts();
  const hostId = hosts.data?.[0]?.id ?? null;
  const apps = useApps(hostId);
  const games = useGames(hostId);
  const canAdmin = me.data?.permissions.canAdmin ?? false;
  // Only an administrator can read the channels; the step is hidden for others.
  const channels = useNotifications(canAdmin);
  const [dismissed, setDismissed] = useState(() => {
    try {
      return window.localStorage.getItem(KEY) === '1';
    } catch {
      return false;
    }
  });

  const steps: Step[] = [
    {
      id: 'app',
      label: 'Run your first app',
      hint: 'Start one from the catalogue, for example Jellyfin.',
      done: (apps.data?.length ?? 0) > 0,
      to: '/stacks/new',
    },
    {
      id: 'game',
      label: 'Create a game server',
      hint: 'Minecraft, Valheim, Factorio or Terraria, in a few clicks.',
      done: (games.data?.length ?? 0) > 0,
      to: '/games/new',
    },
    {
      id: 'machine',
      label: 'Add another machine',
      hint: 'One command on the other computer and it appears here.',
      done: (hosts.data?.length ?? 0) > 1,
      to: '/machines',
    },
    ...(canAdmin
      ? [
          {
            id: 'notify',
            label: 'Set up a notification channel',
            hint: 'Get a message when something needs attention.',
            done: (channels.data?.length ?? 0) > 0,
            to: '/settings',
          },
        ]
      : []),
  ];

  const done = steps.filter((step) => step.done).length;
  if (dismissed || done === steps.length) return null;

  const dismiss = (): void => {
    setDismissed(true);
    try {
      window.localStorage.setItem(KEY, '1');
    } catch {
      // The card stays dismissed for this page.
    }
  };

  return (
    <Card withBorder radius="md" padding="md" className="hearth-in">
      <Group justify="space-between" mb="xs" wrap="nowrap">
        <div>
          <Text fw={600}>Finish setting up</Text>
          <Text size="xs" c="dimmed">
            {done} of {steps.length} done. Each one opens the page that does it.
          </Text>
        </div>
        <ActionIcon variant="subtle" aria-label="Dismiss this checklist" onClick={dismiss}>
          <IconX size={16} />
        </ActionIcon>
      </Group>
      <Progress
        value={(done / steps.length) * 100}
        size="sm"
        mb="sm"
        animated={done < steps.length}
        aria-label={`${done} of ${steps.length} setup steps done`}
      />
      <Stack gap="xs">
        {steps.map((step) => (
          <Group key={step.id} justify="space-between" wrap="nowrap" gap="sm">
            <Group gap="sm" wrap="nowrap" style={{ minWidth: 0 }}>
              <ThemeIcon
                size="sm"
                radius="xl"
                variant="light"
                color={step.done ? 'green' : 'gray'}
                aria-hidden="true"
              >
                {step.done ? <IconCheck size={12} /> : <IconCircle size={12} />}
              </ThemeIcon>
              <div style={{ minWidth: 0 }}>
                <Text size="sm" td={step.done ? 'line-through' : undefined}>
                  {step.label}
                </Text>
                <Text size="xs" c="dimmed">
                  {step.hint}
                </Text>
              </div>
            </Group>
            {step.done ? (
              <Badge variant="light" color="green">
                Done
              </Badge>
            ) : (
              <Button
                size="compact-xs"
                variant="default"
                style={{ flex: 'none' }}
                onClick={() => void navigate({ to: step.to })}
              >
                Start
              </Button>
            )}
          </Group>
        ))}
      </Stack>
    </Card>
  );
}
