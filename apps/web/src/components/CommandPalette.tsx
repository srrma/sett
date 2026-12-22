import { Box, Group, Kbd, Modal, Text, TextInput, UnstyledButton } from '@mantine/core';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';

import {
  useAppAction,
  useApps,
  useGameAction,
  useGames,
  useHosts,
  useStacks,
} from '../api/queries';

type Entry = {
  id: string;
  group: string;
  label: string;
  /** What happens if you pick it: the consequence line. */
  hint?: string;
  run: () => void;
};

/**
 * One search over everything the page can reach: the pages, each app, each
 * game server, each stack and machine, and the few actions that are safe to
 * run from here. Every entry says what it will do before you press Enter.
 */
export function CommandPalette({ opened, onClose }: { opened: boolean; onClose: () => void }) {
  const navigate = useNavigate();
  const hosts = useHosts();
  const hostId = hosts.data?.[0]?.id ?? null;
  const apps = useApps(hostId);
  const stacks = useStacks(hostId);
  const games = useGames(hostId);
  const appAction = useAppAction();
  const gameAction = useGameAction();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!opened) return;
    setQuery('');
    setSelected(0);
  }, [opened]);

  const entries = useMemo<Entry[]>(() => {
    const go = (to: string): (() => void) => {
      return () => {
        onClose();
        void navigate({ to });
      };
    };
    const pages: Entry[] = [
      { id: 'page-home', group: 'Pages', label: 'Home', run: go('/') },
      { id: 'page-apps', group: 'Pages', label: 'Apps', run: go('/apps') },
      { id: 'page-stacks', group: 'Pages', label: 'Stacks', run: go('/stacks') },
      { id: 'page-games', group: 'Pages', label: 'Game servers', run: go('/games') },
      { id: 'page-machines', group: 'Pages', label: 'Machines', run: go('/machines') },
      { id: 'page-monitors', group: 'Pages', label: 'Monitors', run: go('/monitors') },
      { id: 'page-settings', group: 'Pages', label: 'Settings', run: go('/settings') },
      {
        id: 'new-stack',
        group: 'Actions',
        label: 'New stack',
        hint: 'Opens the stack builder.',
        run: go('/stacks/new'),
      },
      {
        id: 'new-game',
        group: 'Actions',
        label: 'New game server',
        hint: 'Opens the game wizard.',
        run: go('/games/new'),
      },
      {
        id: 'add-machine',
        group: 'Actions',
        label: 'Add another machine',
        hint: 'Shows the one-line command for a second machine.',
        run: go('/machines'),
      },
    ];

    const appEntries = (apps.data ?? []).flatMap((app): Entry[] => {
      const name = app.displayName ?? app.name;
      const list: Entry[] = [
        { id: `app-${app.id}`, group: 'Apps', label: `Open ${name}`, run: go(`/apps/${app.id}`) },
      ];
      if (app.state === 'running') {
        list.push({
          id: `app-stop-${app.id}`,
          group: 'Apps',
          label: `Stop ${name}`,
          hint: 'It is given time to shut down cleanly.',
          run: () => {
            onClose();
            void appAction.mutateAsync({ appId: app.id, action: 'stop' }).catch(() => undefined);
          },
        });
      } else {
        list.push({
          id: `app-start-${app.id}`,
          group: 'Apps',
          label: `Start ${name}`,
          hint: 'Starts the container as it was.',
          run: () => {
            onClose();
            void appAction.mutateAsync({ appId: app.id, action: 'start' }).catch(() => undefined);
          },
        });
      }
      return list;
    });

    const gameEntries = (games.data ?? []).flatMap((game): Entry[] => {
      const list: Entry[] = [
        {
          id: `game-${game.id}`,
          group: 'Game servers',
          label: `Open ${game.name}`,
          run: go(`/games/${game.id}`),
        },
      ];
      if (game.state === 'running') {
        list.push({
          id: `game-stop-${game.id}`,
          group: 'Game servers',
          label: `Stop ${game.name}`,
          hint: 'Players are disconnected; the world is saved first.',
          run: () => {
            onClose();
            void gameAction.mutateAsync({ gameId: game.id, action: 'stop' }).catch(() => undefined);
          },
        });
      } else {
        list.push({
          id: `game-start-${game.id}`,
          group: 'Game servers',
          label: `Start ${game.name}`,
          hint: 'Starts the server and its world.',
          run: () => {
            onClose();
            void gameAction
              .mutateAsync({ gameId: game.id, action: 'start' })
              .catch(() => undefined);
          },
        });
      }
      return list;
    });

    const stackEntries = (stacks.data ?? []).map((stack): Entry => ({
      id: `stack-${stack.id}`,
      group: 'Stacks',
      label: `Open ${stack.name}`,
      run: go(`/stacks/${stack.id}`),
    }));

    const machineEntries = (hosts.data ?? []).map((host): Entry => ({
      id: `machine-${host.id}`,
      group: 'Machines',
      label: host.kind === 'local' ? `${host.name} (this machine)` : host.name,
      hint: host.status === 'online' ? undefined : `It is ${host.status}.`,
      run: go(`/machines/${host.id}`),
    }));

    return [...pages, ...appEntries, ...gameEntries, ...stackEntries, ...machineEntries];
  }, [apps.data, games.data, stacks.data, hosts.data, appAction, gameAction, navigate, onClose]);

  const needle = query.trim().toLowerCase();
  const filtered =
    needle === ''
      ? entries
      : entries.filter((entry) =>
          `${entry.group} ${entry.label} ${entry.hint ?? ''}`.toLowerCase().includes(needle),
        );
  const clamped = filtered.length === 0 ? 0 : Math.min(selected, filtered.length - 1);

  useEffect(() => {
    const node = listRef.current?.querySelector('[data-selected="true"]');
    node?.scrollIntoView({ block: 'nearest' });
  }, [clamped]);

  let lastGroup = '';
  return (
    <Modal
      closeButtonProps={{ 'aria-label': 'Close' }}
      opened={opened}
      onClose={onClose}
      size="lg"
      withCloseButton={false}
      padding={0}
    >
      <TextInput
        autoFocus
        placeholder="Search pages, apps, games, machines, actions…"
        aria-label="Search commands"
        value={query}
        leftSection={
          <Text size="xs" c="dimmed">
            ⌘K
          </Text>
        }
        onChange={(event) => {
          setQuery(event.currentTarget.value);
          setSelected(0);
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            setSelected((current) => Math.min(filtered.length - 1, current + 1));
          } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            setSelected((current) => Math.max(0, current - 1));
          } else if (event.key === 'Enter') {
            event.preventDefault();
            filtered[clamped]?.run();
          }
        }}
        size="md"
        styles={{ input: { border: 0, borderRadius: 0, fontSize: 16, height: 52 } }}
      />
      <Box
        ref={listRef}
        style={{ maxHeight: 'min(60vh, 520px)', overflowY: 'auto', paddingBottom: 8 }}
      >
        {filtered.length === 0 ? (
          <Text size="sm" c="dimmed" p="md">
            Nothing matches “{query}”.
          </Text>
        ) : (
          filtered.map((entry, index) => {
            const header = entry.group !== lastGroup ? entry.group : null;
            lastGroup = entry.group;
            const isSelected = index === clamped;
            return (
              <Box key={entry.id}>
                {header ? (
                  <Text size="xs" c="dimmed" fw={600} tt="uppercase" px="md" pt="sm" pb={4}>
                    {header}
                  </Text>
                ) : null}
                <UnstyledButton
                  data-selected={isSelected}
                  onMouseEnter={() => setSelected(index)}
                  onClick={() => entry.run()}
                  style={{
                    display: 'block',
                    width: '100%',
                    padding: '8px 16px',
                    background: isSelected ? 'var(--mantine-color-default-hover)' : undefined,
                  }}
                >
                  <Group justify="space-between" wrap="nowrap" gap="sm">
                    <Text size="sm" fw={500} lineClamp={1}>
                      {entry.label}
                    </Text>
                    {entry.hint ? (
                      <Text size="xs" c="dimmed" lineClamp={1} ta="right">
                        {entry.hint}
                      </Text>
                    ) : null}
                  </Group>
                </UnstyledButton>
              </Box>
            );
          })
        )}
      </Box>
      <Group
        gap="xs"
        px="md"
        py="xs"
        style={{ borderTop: '1px solid var(--mantine-color-default-border)' }}
      >
        <Text size="xs" c="dimmed">
          <Kbd>↑</Kbd> <Kbd>↓</Kbd> to move, <Kbd>Enter</Kbd> to pick, <Kbd>Esc</Kbd> to close
        </Text>
      </Group>
    </Modal>
  );
}
