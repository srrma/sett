import {
  ActionIcon,
  AppShell,
  Button,
  Group,
  Kbd,
  Menu,
  Modal,
  Table,
  Text,
  Title,
  UnstyledButton,
} from '@mantine/core';
import {
  IconApps,
  IconDeviceGamepad2,
  IconDots,
  IconEye,
  IconEyeOff,
  IconHome,
  IconSearch,
} from '@tabler/icons-react';
import { Link, useRouterState } from '@tanstack/react-router';
import { useEffect, useState, type ReactNode } from 'react';

import { useAdvanced } from '../advanced';
import { CommandPalette } from './CommandPalette';

/**
 * The frame every page shares. On a wide screen the destinations are inline;
 * on a phone they become a bottom bar (Home, Apps, Games, More), which is
 * where a thumb can reach them.
 *
 * A menu item that leads nowhere is worse than a short menu, so only the
 * pages that exist appear here.
 */
const NAV = [
  { to: '/', label: 'Home' },
  { to: '/apps', label: 'Apps' },
  { to: '/stacks', label: 'Stacks' },
  { to: '/games', label: 'Games' },
  { to: '/machines', label: 'Machines' },
  { to: '/monitors', label: 'Monitors' },
  { to: '/settings', label: 'Settings' },
] as const;

const linkStyle = {
  textDecoration: 'none',
  color: 'inherit',
  whiteSpace: 'nowrap',
} as const;

const activeStyle = {
  ...linkStyle,
  color: 'var(--mantine-primary-color-light-color)',
} as const;

const SHORTCUTS: { keys: string[]; what: string }[] = [
  { keys: ['⌘', 'K'], what: 'Search and commands (Ctrl-K on other keyboards)' },
  { keys: ['↑', '↓'], what: 'Move through the command list' },
  { keys: ['Enter'], what: 'Open the chosen entry' },
  { keys: ['Esc'], what: 'Close a dialog or the command list' },
  { keys: ['?'], what: 'This list' },
];

export function Shell({ children }: { children: ReactNode }) {
  const [palette, setPalette] = useState(false);
  const [shortcuts, setShortcuts] = useState(false);
  const { advanced, setAdvanced } = useAdvanced();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const isCurrent = (to: string): boolean =>
    to === '/' ? pathname === '/' : pathname.startsWith(to);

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

  return (
    <AppShell header={{ height: 56 }} padding="md">
      <AppShell.Header component="nav" aria-label="Top bar">
        <Group h="100%" px={{ base: 'sm', sm: 'md' }} gap="md" wrap="nowrap">
          <Title order={1} size="h4" style={{ whiteSpace: 'nowrap' }}>
            Hearth
          </Title>
          <Group
            gap="md"
            wrap="nowrap"
            visibleFrom="md"
            style={{ overflowX: 'auto', flexShrink: 1, minWidth: 0 }}
          >
            {NAV.map((item) => (
              <Link
                key={item.to}
                to={item.to}
                style={isCurrent(item.to) ? activeStyle : linkStyle}
                activeOptions={{ exact: item.to === '/' }}
              >
                <Text size="sm" fw={500}>
                  {item.label}
                </Text>
              </Link>
            ))}
          </Group>
          <Group gap="xs" ml="auto" wrap="nowrap">
            <ActionIcon
              variant="default"
              aria-label="Search and commands (Command K)"
              onClick={() => setPalette(true)}
            >
              <IconSearch size={16} />
            </ActionIcon>
            <Button component={Link} to="/stacks/new" size="compact-sm">
              + Add
            </Button>
            <Menu position="bottom-end" withArrow>
              <Menu.Target>
                <ActionIcon variant="subtle" aria-label="More options">
                  <IconDots size={18} />
                </ActionIcon>
              </Menu.Target>
              <Menu.Dropdown>
                <Menu.Item onClick={() => setPalette(true)}>Search and commands</Menu.Item>
                <Menu.Item onClick={() => setShortcuts(true)}>Keyboard shortcuts</Menu.Item>
                <Menu.Item
                  leftSection={advanced ? <IconEyeOff size={14} /> : <IconEye size={14} />}
                  onClick={() => setAdvanced(!advanced)}
                >
                  {advanced ? 'Hide advanced details' : 'Show advanced details'}
                </Menu.Item>
                <Menu.Divider />
                <Menu.Item component={Link} to="/stacks">
                  Stacks
                </Menu.Item>
                <Menu.Item component={Link} to="/settings">
                  Settings
                </Menu.Item>
              </Menu.Dropdown>
            </Menu>
          </Group>
        </Group>
      </AppShell.Header>
      <AppShell.Main className="hearth-main">{children}</AppShell.Main>
      <nav className="hearth-mobile-nav" aria-label="Main">
        {[
          { to: '/', label: 'Home', icon: <IconHome size={20} /> },
          { to: '/apps', label: 'Apps', icon: <IconApps size={20} /> },
          { to: '/games', label: 'Games', icon: <IconDeviceGamepad2 size={20} /> },
        ].map((item) => (
          <Link
            key={item.to}
            to={item.to}
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 2,
              minHeight: 44,
              flex: 1,
              color: isCurrent(item.to) ? 'var(--mantine-primary-color-light-color)' : 'inherit',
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
            <Menu.Item component={Link} to="/stacks">
              Stacks
            </Menu.Item>
            <Menu.Item component={Link} to="/machines">
              Machines
            </Menu.Item>
            <Menu.Item component={Link} to="/monitors">
              Monitors
            </Menu.Item>
            <Menu.Item component={Link} to="/settings">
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
