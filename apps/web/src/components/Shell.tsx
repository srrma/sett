import {
  ActionIcon,
  AppShell,
  Button,
  Group,
  Kbd,
  Menu,
  Modal,
  ScrollArea,
  Table,
  Text,
  Tooltip,
  UnstyledButton,
  useMantineColorScheme,
} from '@mantine/core';
import {
  IconActivity,
  IconApps,
  IconBell,
  IconBox,
  IconChevronDown,
  IconDeviceGamepad2,
  IconDots,
  IconEye,
  IconEyeOff,
  IconHome,
  IconKeyboard,
  IconLogout,
  IconMoon,
  IconPlus,
  IconSearch,
  IconServer2,
  IconSettings,
  IconStack2,
  IconSun,
  IconUser,
} from '@tabler/icons-react';
import { Link, useNavigate, useRouterState } from '@tanstack/react-router';
import { useEffect, useState, type ReactNode } from 'react';

import { useActiveAlerts, useMe } from '../api/queries';
import { apiPost } from '../api/client';
import { useAdvanced } from '../advanced';
import { useSelectedHost } from '../host-context';
import { CommandPalette } from './CommandPalette';
import { Logo } from './Logo';

/**
 * The frame every page shares. A persistent sidebar on a wide screen (the
 * familiar shape of a server console), a bottom bar on a phone (Home, Apps,
 * Games, Machines, More), one place to switch machine, and the search palette
 * everywhere.
 */
const NAV: { group: string; items: { to: string; label: string; icon: ReactNode }[] }[] = [
  {
    group: 'Overview',
    items: [
      { to: '/', label: 'Home', icon: <IconHome size={17} /> },
      { to: '/machines', label: 'Machines', icon: <IconServer2 size={17} /> },
    ],
  },
  {
    group: 'Workloads',
    items: [
      { to: '/apps', label: 'Apps', icon: <IconBox size={17} /> },
      { to: '/stacks', label: 'Stacks', icon: <IconStack2 size={17} /> },
      { to: '/games', label: 'Game servers', icon: <IconDeviceGamepad2 size={17} /> },
    ],
  },
  {
    group: 'Operations',
    items: [{ to: '/monitors', label: 'Monitors', icon: <IconActivity size={17} /> }],
  },
];

const MOBILE_NAV = [
  { to: '/', label: 'Home', icon: <IconHome size={20} /> },
  { to: '/apps', label: 'Apps', icon: <IconApps size={20} /> },
  { to: '/games', label: 'Games', icon: <IconDeviceGamepad2 size={20} /> },
  { to: '/machines', label: 'Machines', icon: <IconServer2 size={20} /> },
];

const SHORTCUTS: { keys: string[]; what: string }[] = [
  { keys: ['⌘', 'K'], what: 'Search and commands (Ctrl-K on other keyboards)' },
  { keys: ['↑', '↓'], what: 'Move through the command list' },
  { keys: ['Enter'], what: 'Open the chosen entry' },
  { keys: ['Esc'], what: 'Close a dialog or the command list' },
  { keys: ['?'], what: 'This list' },
];

function sectionFor(pathname: string): string {
  if (pathname === '/') return 'Home';
  if (pathname.startsWith('/settings')) return 'Settings';
  const root = '/' + pathname.split('/')[1];
  const found = NAV.flatMap((group) => group.items).find(
    (item) => item.to !== '/' && (root === item.to || pathname.startsWith(item.to + '/')),
  );
  return found?.label ?? 'Sett';
}

export function Shell({ children }: { children: ReactNode }) {
  const [palette, setPalette] = useState(false);
  const [shortcuts, setShortcuts] = useState(false);
  const { advanced, setAdvanced } = useAdvanced();
  const { selected, hosts, select } = useSelectedHost();
  const me = useMe();
  const alerts = useActiveAlerts();
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const { colorScheme, setColorScheme } = useMantineColorScheme();
  const isDark = colorScheme === 'dark';
  const isCurrent = (to: string): boolean =>
    to === '/' ? pathname === '/' : pathname.startsWith(to);
  const alertCount = alerts.data?.length ?? 0;

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setPalette(true);
        return;
      }
      const target = event.target as HTMLElement | null;
      const typing =
        target !== null &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);
      if (event.key === '?' && !typing && !event.metaKey && !event.ctrlKey) {
        setShortcuts(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  async function signOut(): Promise<void> {
    await apiPost('/auth/logout').catch(() => undefined);
    void navigate({ to: '/login' });
  }

  const hostSwitcher = (
    <Menu position="bottom-start" width={230} withArrow>
      <Menu.Target>
        <UnstyledButton className="sett-host-button" aria-label="Choose machine">
          <span
            className="sett-dot"
            data-state={
              selected?.status === 'online'
                ? 'online'
                : selected?.status === 'degraded'
                  ? 'degraded'
                  : selected?.status === 'offline'
                    ? 'offline'
                    : 'unknown'
            }
          />
          <span style={{ minWidth: 0, flex: 1 }}>
            <span
              className="sett-host-name"
              style={{
                display: 'block',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {selected?.name ?? 'This machine'}
            </span>
            <span className="sett-host-kind" style={{ display: 'block' }}>
              {selected?.kind === 'agent' ? 'Remote machine' : 'This machine'} ·{' '}
              {selected?.status ?? 'unknown'}
            </span>
          </span>
          <IconChevronDown size={14} style={{ flex: 'none', opacity: 0.6 }} />
        </UnstyledButton>
      </Menu.Target>
      <Menu.Dropdown>
        <Menu.Label>Machines</Menu.Label>
        {hosts.map((host) => (
          <Menu.Item
            key={host.id}
            onClick={() => select(host.id)}
            leftSection={
              <span
                className="sett-dot"
                data-state={
                  host.status === 'online'
                    ? 'online'
                    : host.status === 'degraded'
                      ? 'degraded'
                      : host.status === 'offline'
                        ? 'offline'
                        : 'unknown'
                }
              />
            }
          >
            <Text size="sm" fw={host.id === selected?.id ? 600 : 400}>
              {host.name}
            </Text>
            <Text size="xs" c="dimmed">
              {host.kind === 'agent' ? 'Remote' : 'Local'} · {host.status}
            </Text>
          </Menu.Item>
        ))}
        <Menu.Divider />
        <Menu.Item leftSection={<IconPlus size={14} />} component={Link} to="/machines">
          Add a machine
        </Menu.Item>
      </Menu.Dropdown>
    </Menu>
  );

  const alertMenu = (
    <Menu position="bottom-end" width={280} withArrow>
      <Menu.Target>
        <Tooltip label="Alerts">
          <ActionIcon variant="default" aria-label={`Alerts (${alertCount})`} pos="relative">
            <IconBell size={17} />
            {alertCount > 0 ? (
              <span
                style={{
                  position: 'absolute',
                  top: -4,
                  right: -4,
                  minWidth: 16,
                  height: 16,
                  padding: '0 4px',
                  borderRadius: 999,
                  background: 'var(--sett-bad)',
                  color: '#fff',
                  fontSize: 10,
                  fontWeight: 700,
                  display: 'grid',
                  placeItems: 'center',
                }}
              >
                {alertCount}
              </span>
            ) : null}
          </ActionIcon>
        </Tooltip>
      </Menu.Target>
      <Menu.Dropdown>
        <Menu.Label>Active alerts</Menu.Label>
        {alertCount === 0 ? (
          <Text size="sm" c="dimmed" p="xs">
            Nothing is firing right now.
          </Text>
        ) : (
          (alerts.data ?? []).slice(0, 6).map((alert) => (
            <Menu.Item
              key={`${alert.ruleId}:${alert.hostId}`}
              onClick={() =>
                void navigate({ to: '/machines/$machineId', params: { machineId: alert.hostId } })
              }
              leftSection={
                <span
                  className="sett-dot"
                  data-state={alert.status === 'firing' ? 'down' : 'pending'}
                />
              }
            >
              <Text size="sm">
                {alert.metric.replace('_pct', '').replace('_', ' ')} · {alert.status}
              </Text>
              <Text size="xs" c="dimmed">
                {alert.value === null ? 'no reading' : `${Math.round(alert.value * 10) / 10}`} over{' '}
                {alert.threshold}
              </Text>
            </Menu.Item>
          ))
        )}
        <Menu.Divider />
        <Menu.Item component={Link} to="/monitors" leftSection={<IconActivity size={14} />}>
          Open monitors
        </Menu.Item>
      </Menu.Dropdown>
    </Menu>
  );

  const addMenu = (
    <Menu position="bottom-end" withArrow>
      <Menu.Target>
        <Button size="compact-sm" leftSection={<IconPlus size={14} />}>
          Add
        </Button>
      </Menu.Target>
      <Menu.Dropdown>
        <Menu.Item component={Link} to="/stacks/new" leftSection={<IconStack2 size={14} />}>
          New stack
        </Menu.Item>
        <Menu.Item component={Link} to="/games/new" leftSection={<IconDeviceGamepad2 size={14} />}>
          New game server
        </Menu.Item>
        <Menu.Item component={Link} to="/machines" leftSection={<IconServer2 size={14} />}>
          Add a machine
        </Menu.Item>
      </Menu.Dropdown>
    </Menu>
  );

  return (
    <AppShell
      header={{ height: 56 }}
      navbar={{ width: 248, breakpoint: 'md', collapsed: { mobile: true } }}
      padding={{ base: 'md', sm: 'lg' }}
    >
      <AppShell.Navbar p="sm" style={{ background: 'var(--sett-surface)' }}>
        <AppShell.Section>
          <Link to="/" className="sett-brand">
            <Logo size={30} />
            <span>
              <span className="sett-brand-name" style={{ display: 'block' }}>
                Sett
              </span>
              <span className="sett-brand-sub" style={{ display: 'block' }}>
                Homelab console
              </span>
            </span>
          </Link>
          <div style={{ marginTop: 12 }}>{hostSwitcher}</div>
        </AppShell.Section>

        <AppShell.Section grow component={ScrollArea} mt={6}>
          {NAV.map((group) => (
            <div key={group.group}>
              <div className="sett-nav-group">{group.group}</div>
              {group.items.map((item) => (
                <Link
                  key={item.to}
                  to={item.to}
                  className="sett-nav-link"
                  data-active={isCurrent(item.to)}
                  aria-current={isCurrent(item.to) ? 'page' : undefined}
                  activeOptions={{ exact: item.to === '/' }}
                >
                  {item.icon}
                  <span style={{ flex: 1 }}>{item.label}</span>
                  {item.to === '/monitors' && alertCount > 0 ? (
                    <span className="sett-nav-badge">{alertCount}</span>
                  ) : null}
                </Link>
              ))}
            </div>
          ))}
        </AppShell.Section>

        <AppShell.Section className="sett-nav-footer">
          <Link to="/settings" className="sett-nav-link" data-active={isCurrent('/settings')}>
            <IconSettings size={17} />
            <span style={{ flex: 1 }}>Settings</span>
          </Link>
          <Menu position="top-start" width={220} withArrow>
            <Menu.Target>
              <UnstyledButton
                className="sett-nav-link"
                style={{ width: '100%' }}
                aria-label="Account"
              >
                <IconUser size={17} />
                <span
                  style={{
                    flex: 1,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {me.data?.user.name ?? 'Account'}
                </span>
                <IconDots size={15} style={{ opacity: 0.5 }} />
              </UnstyledButton>
            </Menu.Target>
            <Menu.Dropdown>
              <Menu.Label>{me.data?.user.email ?? 'Signed in'}</Menu.Label>
              <Menu.Item
                leftSection={<IconKeyboard size={14} />}
                onClick={() => setShortcuts(true)}
              >
                Keyboard shortcuts
              </Menu.Item>
              <Menu.Item
                leftSection={advanced ? <IconEyeOff size={14} /> : <IconEye size={14} />}
                onClick={() => setAdvanced(!advanced)}
              >
                {advanced ? 'Hide advanced details' : 'Show advanced details'}
              </Menu.Item>
              <Menu.Divider />
              <Menu.Item leftSection={<IconLogout size={14} />} onClick={() => void signOut()}>
                Sign out
              </Menu.Item>
            </Menu.Dropdown>
          </Menu>
        </AppShell.Section>
      </AppShell.Navbar>

      <AppShell.Header
        component="nav"
        aria-label="Top bar"
        style={{ background: 'var(--sett-surface)' }}
      >
        <Group
          h="100%"
          px={{ base: 'sm', sm: 'md' }}
          gap="sm"
          wrap="nowrap"
          justify="space-between"
        >
          <Group gap="xs" wrap="nowrap" style={{ minWidth: 0 }}>
            <span
              className="sett-dot"
              data-state={
                selected?.status === 'online' ? 'online' : (selected?.status ?? 'unknown')
              }
            />
            <Text size="sm" fw={600} style={{ whiteSpace: 'nowrap' }}>
              {sectionFor(pathname)}
            </Text>
          </Group>
          <Group gap="xs" wrap="nowrap">
            <Button
              variant="default"
              size="compact-sm"
              leftSection={<IconSearch size={14} />}
              rightSection={
                <Kbd visibleFrom="sm" size="xs">
                  ⌘K
                </Kbd>
              }
              onClick={() => setPalette(true)}
            >
              Search
            </Button>
            {addMenu}
            {alertMenu}
            <Tooltip label={isDark ? 'Switch to light' : 'Switch to dark'}>
              <ActionIcon
                variant="default"
                aria-label="Switch colour scheme"
                onClick={() => setColorScheme(isDark ? 'light' : 'dark')}
              >
                {isDark ? <IconSun size={17} /> : <IconMoon size={17} />}
              </ActionIcon>
            </Tooltip>
          </Group>
        </Group>
      </AppShell.Header>

      <AppShell.Main className="sett-main">
        <div className="sett-page">{children}</div>
      </AppShell.Main>

      <nav className="sett-mobile-nav" aria-label="Main">
        {MOBILE_NAV.map((item) => (
          <Link
            key={item.to}
            to={item.to}
            activeOptions={{ exact: item.to === '/' }}
            aria-current={isCurrent(item.to) ? 'page' : undefined}
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 2,
              minHeight: 44,
              flex: 1,
              color: isCurrent(item.to) ? 'var(--sett-accent)' : 'inherit',
              textDecoration: 'none',
            }}
          >
            {item.icon}
            <Text size="xs">{item.label}</Text>
          </Link>
        ))}
        <Menu position="top" withArrow>
          <Menu.Target>
            <UnstyledButton
              aria-label="More pages"
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 2,
                minHeight: 44,
                flex: 1,
              }}
            >
              <IconDots size={20} />
              <Text size="xs">More</Text>
            </UnstyledButton>
          </Menu.Target>
          <Menu.Dropdown>
            <Menu.Item leftSection={<IconStack2 size={14} />} component={Link} to="/stacks">
              Stacks
            </Menu.Item>
            <Menu.Item leftSection={<IconActivity size={14} />} component={Link} to="/monitors">
              Monitors
            </Menu.Item>
            <Menu.Item leftSection={<IconSettings size={14} />} component={Link} to="/settings">
              Settings
            </Menu.Item>
          </Menu.Dropdown>
        </Menu>
      </nav>

      <CommandPalette opened={palette} onClose={() => setPalette(false)} />
      <Modal
        opened={shortcuts}
        onClose={() => setShortcuts(false)}
        title="Keyboard shortcuts"
        closeButtonProps={{ 'aria-label': 'Close' }}
      >
        <Table verticalSpacing="sm">
          <Table.Tbody>
            {SHORTCUTS.map((row) => (
              <Table.Tr key={row.what}>
                <Table.Td style={{ width: 120 }}>
                  <Group gap={4}>
                    {row.keys.map((key) => (
                      <Kbd key={key}>{key}</Kbd>
                    ))}
                  </Group>
                </Table.Td>
                <Table.Td>
                  <Text size="sm">{row.what}</Text>
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Modal>
    </AppShell>
  );
}
