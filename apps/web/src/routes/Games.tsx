import { Alert, Badge, Button, Card, Group, Loader, SimpleGrid, Stack, Text } from '@mantine/core';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, type ReactNode } from 'react';

import type { GameSummary } from '@sett/shared';

import { useGames, useMe, useSetupStatus } from '../api/queries';
import { Shell } from '../components/Shell';
import { useSelectedHost } from '../host-context';
import { StatusDot } from '../components/StatusDot';
import { useEventBus } from '../hooks/useEventBus';

function stateLabel(game: GameSummary): string {
  if (game.state === 'running') return 'Running';
  if (game.state === 'starting') return 'Starting';
  if (game.state === 'stopping') return 'Stopping';
  return 'Stopped';
}

function playersLabel(game: GameSummary): string | null {
  if (!game.players || game.players.online === null) return null;
  const count = `${game.players.online}${game.players.estimated ? '?' : ''}`;
  return game.players.max === null ? `${count} playing` : `${count} of ${game.players.max} playing`;
}

export function Games() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const setup = useSetupStatus();
  const me = useMe();
  const { selected, localHost: host, select } = useSelectedHost();
  const games = useGames(host?.id ?? null);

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
      if (event.type === 'game.state' || event.type === 'app.state') {
        void queryClient.invalidateQueries({ queryKey: ['games'] });
      }
    },
    onGap: () => {
      void queryClient.invalidateQueries({ queryKey: ['games'] });
    },
  });

  const canOperate = me.data?.permissions.canOperate ?? false;

  if (setup.isLoading || me.isLoading) {
    return (
      <Shell>
        <Group justify="center" py="xl">
          <Loader role="status" aria-label="Loading games" />
        </Group>
      </Shell>
    );
  }

  return (
    <Shell>
      <Stack gap="md">
        <Group justify="space-between">
          <div>
            <h1 className="sett-page-title">Game servers</h1>
          </div>
          {canOperate ? (
            <Button component={Link} to="/games/new">
              New game server
            </Button>
          ) : null}
        </Group>

        {selected && host && selected.id !== host.id ? (
          <Alert color="gray" title={`Showing ${host.name}`}>
            <Text size="sm">Game servers on {selected.name} are not managed yet.</Text>
            <Button size="xs" variant="default" mt="sm" onClick={() => select(host.id)}>
              Switch back to {host.name}
            </Button>
          </Alert>
        ) : null}

        {games.isError ? (
          <Alert color="red" title="The game list could not load">
            <Text size="sm">
              {games.error instanceof Error
                ? games.error.message
                : 'Reload the page. If it keeps happening, check that Docker is running on this machine.'}
            </Text>
            <Button size="xs" variant="default" mt="sm" onClick={() => void games.refetch()}>
              Try again
            </Button>
          </Alert>
        ) : null}

        {games.isLoading ? (
          <Group justify="center" py="xl">
            <Loader role="status" aria-label="Loading games" />
          </Group>
        ) : null}

        {games.data && games.data.length > 0 ? (
          <SimpleGrid cols={{ base: 1, sm: 2, lg: 3 }} spacing="md">
            {games.data.map((game) => (
              <Link
                key={game.id}
                to="/games/$gameId"
                params={{ gameId: game.id }}
                style={{ textDecoration: 'none', color: 'inherit' }}
              >
                <Card withBorder radius="md" padding="md" h="100%">
                  <Group justify="space-between" align="flex-start">
                    <Stack gap={2}>
                      <Text fw={600}>{game.name}</Text>
                      <Text size="xs" c="dimmed">
                        {game.templateId}
                      </Text>
                    </Stack>
                    <Badge variant="light" color={game.state === 'running' ? 'green' : 'gray'}>
                      {stateLabel(game)}
                    </Badge>
                  </Group>
                  <Group gap="xs" mt="sm">
                    <StatusDot
                      state={
                        game.state === 'running'
                          ? 'running'
                          : game.state === 'starting'
                            ? 'starting'
                            : 'stopped'
                      }
                    />
                    <Text size="xs" c="dimmed">
                      Port {game.gamePort ?? '—'}
                      {playersLabel(game) ? ` · ${playersLabel(game)}` : ''}
                    </Text>
                  </Group>
                </Card>
              </Link>
            ))}
          </SimpleGrid>
        ) : null}

        {!games.isLoading && !games.isError && games.data?.length === 0 ? (
          <EmptyGames canOperate={canOperate} />
        ) : null}
      </Stack>
    </Shell>
  );
}

function EmptyGames({ canOperate }: { canOperate: boolean }): ReactNode {
  return (
    <Stack gap="xs" align="flex-start">
      <Text c="dimmed" size="sm">
        No game servers yet. Start a Minecraft world for friends and family in a few clicks.
      </Text>
      {canOperate ? (
        <Button component={Link} to="/games/new" variant="default">
          Create your first server
        </Button>
      ) : null}
    </Stack>
  );
}
