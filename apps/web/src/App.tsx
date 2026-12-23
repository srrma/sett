import { Group, Loader, MantineProvider, createTheme } from '@mantine/core';
import { Notifications } from '@mantine/notifications';
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createRootRoute, createRoute, createRouter } from '@tanstack/react-router';
import { lazy, Suspense, type ComponentType, type ReactElement } from 'react';

import { AdvancedProvider } from './advanced';
import { HostProvider } from './host-context';
import { AppErrorBoundary } from './components/AppErrorBoundary';
import { queryClient } from './query-client';
import { Home } from './routes/Home';

const theme = createTheme({
  // Ember: the one accent, warm enough to belong to the name and dark enough
  // for white button labels to clear WCAG AA.
  primaryColor: 'orange',
  primaryShade: { light: 8, dark: 7 },
  fontFamily:
    "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Inter', Roboto, 'Helvetica Neue', Arial, sans-serif",
  defaultRadius: 'md',
  headings: { fontWeight: '650' },
  components: {
    Card: { defaultProps: { radius: 'md', withBorder: true } },
    Paper: { defaultProps: { radius: 'md' } },
    Button: { defaultProps: { radius: 'md' } },
    Badge: { defaultProps: { radius: 'sm' } },
    Table: { defaultProps: { verticalSpacing: 'sm', highlightOnHover: true } },
    Modal: { defaultProps: { radius: 'md' } },
  },
});

/**
 * Each page is its own chunk: the first screen ships Home, the shell and the
 * shared queries, not the terminal or the editor of a page nobody opened.
 */
const CHUNK_RELOAD_KEY = 'sett.chunk-reload';

function page(load: () => Promise<{ default: ComponentType }>): () => ReactElement {
  const Component = lazy(() =>
    load()
      .then((module) => {
        window.sessionStorage.removeItem(CHUNK_RELOAD_KEY);
        return module;
      })
      .catch((error: unknown) => {
        // A tab left open across an upgrade asks for a chunk the new build no
        // longer has. One reload fetches the new index and its chunks; the
        // stored key stops a loop when the server is really unreachable.
        if (!window.sessionStorage.getItem(CHUNK_RELOAD_KEY)) {
          window.sessionStorage.setItem(CHUNK_RELOAD_KEY, '1');
          window.location.reload();
        }
        throw error;
      }),
  );
  return () => (
    <Suspense
      fallback={
        <Group justify="center" py="xl">
          <Loader aria-label="Loading page" />
        </Group>
      }
    >
      <Component />
    </Suspense>
  );
}

const Apps = page(() => import('./routes/Apps').then((module) => ({ default: module.Apps })));
const AppPage = page(() =>
  import('./routes/AppPage').then((module) => ({ default: module.AppPage })),
);
const Stacks = page(() => import('./routes/Stacks').then((module) => ({ default: module.Stacks })));
const StackPage = page(() =>
  import('./routes/StackPage').then((module) => ({ default: module.StackPage })),
);
const NewStack = page(() =>
  import('./routes/NewStack').then((module) => ({ default: module.NewStack })),
);
const Games = page(() => import('./routes/Games').then((module) => ({ default: module.Games })));
const GamePage = page(() =>
  import('./routes/GamePage').then((module) => ({ default: module.GamePage })),
);
const NewGame = page(() =>
  import('./routes/NewGame').then((module) => ({ default: module.NewGame })),
);
const Machines = page(() =>
  import('./routes/Machines').then((module) => ({ default: module.Machines })),
);
const MachinePage = page(() =>
  import('./routes/MachinePage').then((module) => ({ default: module.MachinePage })),
);
const Monitors = page(() =>
  import('./routes/Monitors').then((module) => ({ default: module.Monitors })),
);
const Settings = page(() =>
  import('./routes/Settings').then((module) => ({ default: module.Settings })),
);
const Setup = page(() => import('./routes/Setup').then((module) => ({ default: module.Setup })));
const Login = page(() => import('./routes/Login').then((module) => ({ default: module.Login })));

const rootRoute = createRootRoute();
const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: '/', component: Home });
const appsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/apps',
  component: Apps,
});
const appRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/apps/$appId',
  component: AppPage,
});
const stacksRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/stacks',
  component: Stacks,
});
const newStackRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/stacks/new',
  component: NewStack,
});
const stackRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/stacks/$stackId',
  component: StackPage,
});
const gamesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/games',
  component: Games,
});
const newGameRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/games/new',
  component: NewGame,
});
const gameRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/games/$gameId',
  component: GamePage,
});
const machinesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/machines',
  component: Machines,
});
const machineRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/machines/$machineId',
  component: MachinePage,
});
const setupRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/setup',
  component: Setup,
});
const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/login',
  component: Login,
});
const monitorsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/monitors',
  component: Monitors,
});
const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/settings',
  component: Settings,
});

const router = createRouter({
  routeTree: rootRoute.addChildren([
    indexRoute,
    appsRoute,
    appRoute,
    stacksRoute,
    newStackRoute,
    stackRoute,
    gamesRoute,
    newGameRoute,
    gameRoute,
    machinesRoute,
    machineRoute,
    monitorsRoute,
    settingsRoute,
    setupRoute,
    loginRoute,
  ]),
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}

export function App() {
  return (
    <MantineProvider defaultColorScheme="auto" theme={theme}>
      <Notifications />
      <AdvancedProvider>
        <QueryClientProvider client={queryClient}>
          <HostProvider>
            <AppErrorBoundary>
              <RouterProvider router={router} />
            </AppErrorBoundary>
          </HostProvider>
        </QueryClientProvider>
      </AdvancedProvider>
    </MantineProvider>
  );
}
