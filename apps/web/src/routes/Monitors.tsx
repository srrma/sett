import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  Card,
  Drawer,
  Group,
  Loader,
  Menu,
  Modal,
  NumberInput,
  Select,
  SegmentedControl,
  SimpleGrid,
  Stack,
  Switch,
  Table,
  Tabs,
  Text,
  TextInput,
  Tooltip,
  VisuallyHidden,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import {
  IconActivity,
  IconChartLine,
  IconDots,
  IconPencil,
  IconPlayerPause,
  IconPlayerPlay,
  IconRefresh,
  IconTrash,
} from '@tabler/icons-react';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';

import type {
  AlertLevel,
  AlertMetric,
  AlertRule,
  AlertRuleRequest,
  CreateMonitorRequest,
  Monitor,
  MonitorKind,
  UpdateMonitorRequest,
} from '@hearth/shared';

import {
  useActiveAlerts,
  useAlertRules,
  useCheckMonitor,
  useCreateAlertRule,
  useCreateMonitor,
  useDeleteAlertRule,
  useDeleteMonitor,
  useMe,
  useMonitorEvents,
  useMonitors,
  useSetupStatus,
  useUpdateAlertRule,
  useUpdateMonitor,
} from '../api/queries';
import { Shell } from '../components/Shell';
import { TableSkeleton } from '../components/TableSkeleton';
import { TimeChart } from '../components/TimeChart';
import { StatusDot, type DotState } from '../components/StatusDot';
import { formatWhen } from '../format';

const KIND_LABEL: Record<MonitorKind, string> = {
  http: 'Web page',
  tcp: 'Port',
  ping: 'Ping',
  docker: 'App',
};

const KIND_HINT: Record<MonitorKind, string> = {
  http: 'Full address, for example https://example.lan',
  tcp: 'host:port, for example 192.168.1.20:8080',
  ping: 'One machine name or address',
  docker: 'The id of an app on this machine',
};

const METRIC_LABEL: Record<AlertMetric, string> = {
  cpu_pct: 'CPU',
  mem_pct: 'Memory',
  swap_pct: 'Swap',
  disk_pct: 'Disk',
  temp_c: 'Temperature',
  offline: 'Offline',
};

const METRIC_UNIT: Record<AlertMetric, string> = {
  cpu_pct: '%',
  mem_pct: '%',
  swap_pct: '%',
  disk_pct: '%',
  temp_c: ' °C',
  offline: '',
};

const LEVEL_COLOR: Record<AlertLevel, string> = {
  info: 'blue',
  warning: 'yellow',
  critical: 'red',
};

function dotFor(status: Monitor['status']): { state: DotState; label: string } {
  if (status === 'up') return { state: 'running', label: 'Up' };
  if (status === 'down') return { state: 'crashed', label: 'Down' };
  return { state: 'unknown', label: 'Not checked yet' };
}

type MonitorDraft = {
  name: string;
  kind: MonitorKind;
  target: string;
  intervalS: number;
  timeoutMs: number;
};

const EMPTY_MONITOR: MonitorDraft = {
  name: '',
  kind: 'http',
  target: '',
  intervalS: 60,
  timeoutMs: 5000,
};

type RuleDraft = {
  metric: AlertMetric;
  threshold: number;
  minutes: number;
  level: AlertLevel;
  enabled: boolean;
};

const EMPTY_RULE: RuleDraft = {
  metric: 'cpu_pct',
  threshold: 90,
  minutes: 5,
  level: 'warning',
  enabled: true,
};

export function Monitors() {
  const navigate = useNavigate();
  const setup = useSetupStatus();
  const me = useMe();
  const monitors = useMonitors();
  const alerts = useActiveAlerts();
  const rules = useAlertRules();
  const createMonitor = useCreateMonitor();
  const updateMonitor = useUpdateMonitor();
  const deleteMonitor = useDeleteMonitor();
  const createRule = useCreateAlertRule();
  const updateRule = useUpdateAlertRule();
  const deleteRule = useDeleteAlertRule();
  const checkMonitor = useCheckMonitor();

  const [tab, setTab] = useState<string | null>('monitors');
  const [monitorModal, setMonitorModal] = useState(false);
  const [editingMonitor, setEditingMonitor] = useState<Monitor | null>(null);
  const [draft, setDraft] = useState<MonitorDraft>(EMPTY_MONITOR);
  const [ruleModal, setRuleModal] = useState(false);
  const [editingRule, setEditingRule] = useState<AlertRule | null>(null);
  const [ruleDraft, setRuleDraft] = useState<RuleDraft>(EMPTY_RULE);
  const [historyId, setHistoryId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Monitor | null>(null);

  useEffect(() => {
    if (setup.data?.needsAdmin) {
      void navigate({ to: '/setup' });
      return;
    }
    if (me.isError) void navigate({ to: '/login' });
  }, [setup.data?.needsAdmin, me.isError, navigate]);

  const canOperate = me.data?.permissions.canOperate ?? false;
  const canAdmin = me.data?.permissions.canAdmin ?? false;
  const [historyRange, setHistoryRange] = useState<'1h' | '24h'>('24h');
  const history = useMonitorEvents(historyId, historyRange);

  const say = (title: string, error: unknown): void => {
    notifications.show({
      color: 'red',
      title,
      message: error instanceof Error ? error.message : 'Hearth could not finish that.',
    });
  };

  function openMonitor(monitor: Monitor | null): void {
    setEditingMonitor(monitor);
    setDraft(
      monitor
        ? {
            name: monitor.name,
            kind: monitor.kind,
            target: monitor.target,
            intervalS: monitor.intervalS,
            timeoutMs: monitor.timeoutMs,
          }
        : EMPTY_MONITOR,
    );
    setMonitorModal(true);
  }

  function saveMonitor(): void {
    const input: CreateMonitorRequest = {
      name: draft.name.trim(),
      kind: draft.kind,
      target: draft.target.trim(),
      intervalS: draft.intervalS,
      timeoutMs: draft.timeoutMs,
    };
    if (!input.name || !input.target) return;
    if (editingMonitor) {
      updateMonitor.mutate(
        { id: editingMonitor.id, input: input as UpdateMonitorRequest },
        {
          onSuccess: () => setMonitorModal(false),
          onError: (error) => say('That monitor was not saved', error),
        },
      );
    } else {
      createMonitor.mutate(input, {
        onSuccess: () => setMonitorModal(false),
        onError: (error) => say('That monitor was not created', error),
      });
    }
  }

  function openRule(rule: AlertRule | null): void {
    setEditingRule(rule);
    setRuleDraft(
      rule
        ? {
            metric: rule.metric,
            threshold: rule.threshold,
            minutes: Math.round(rule.forS / 60),
            level: rule.level,
            enabled: rule.enabled,
          }
        : EMPTY_RULE,
    );
    setRuleModal(true);
  }

  function saveRule(): void {
    const input: AlertRuleRequest = {
      metric: ruleDraft.metric,
      threshold: ruleDraft.threshold,
      forS: Math.round(ruleDraft.minutes * 60),
      level: ruleDraft.level,
      enabled: ruleDraft.enabled,
    };
    if (editingRule) {
      updateRule.mutate(
        { id: editingRule.id, input },
        {
          onSuccess: () => setRuleModal(false),
          onError: (error) => say('That rule was not saved', error),
        },
      );
    } else {
      createRule.mutate(input, {
        onSuccess: () => setRuleModal(false),
        onError: (error) => say('That rule was not created', error),
      });
    }
  }

  const events = history.data ?? [];

  return (
    <Shell>
      <Stack gap="lg">
        <Group justify="space-between">
          <div>
            <h1 className="hearth-page-title">Monitors</h1>
            <Text size="sm" c="dimmed">
              Checks that run on a schedule, the alerts they raise, and where those alerts go.
            </Text>
          </div>
          {canOperate ? <Button onClick={() => openMonitor(null)}>Add monitor</Button> : null}
        </Group>

        {alerts.data && alerts.data.length > 0 ? (
          <Alert
            color="orange"
            title={`${alerts.data.length} alert${alerts.data.length === 1 ? '' : 's'} active`}
          >
            <Stack gap={4}>
              {alerts.data.map((alert) => (
                <Text key={`${alert.ruleId}:${alert.hostId}`} size="sm">
                  {METRIC_LABEL[alert.metric]} on {alert.hostId}:{' '}
                  {alert.value === null
                    ? 'no reading'
                    : `${Math.round(alert.value * 10) / 10}${METRIC_UNIT[alert.metric]}`}{' '}
                  (limit {alert.threshold}
                  {METRIC_UNIT[alert.metric]}) · {alert.status === 'firing' ? 'firing' : 'waiting'}
                </Text>
              ))}
            </Stack>
          </Alert>
        ) : null}

        <Tabs value={tab} onChange={setTab}>
          <Tabs.List>
            <Tabs.Tab value="monitors">Checks</Tabs.Tab>
            <Tabs.Tab value="rules">Alert rules</Tabs.Tab>
          </Tabs.List>

          <Tabs.Panel value="monitors" pt="md">
            <Card withBorder radius="md" padding="md">
              {monitors.isLoading ? (
                <TableSkeleton rows={3} columns={6} />
              ) : monitors.data && monitors.data.length > 0 ? (
                <Table.ScrollContainer minWidth={620}>
                  <Table highlightOnHover verticalSpacing="sm">
                    <Table.Thead>
                      <Table.Tr>
                        <Table.Th>Status</Table.Th>
                        <Table.Th>Name</Table.Th>
                        <Table.Th>Kind</Table.Th>
                        <Table.Th>Target</Table.Th>
                        <Table.Th>Latency</Table.Th>
                        <Table.Th>Checked</Table.Th>
                        <Table.Th>
                          <VisuallyHidden>Actions</VisuallyHidden>
                        </Table.Th>
                      </Table.Tr>
                    </Table.Thead>
                    <Table.Tbody>
                      {monitors.data.map((monitor) => {
                        const dot = dotFor(monitor.status);
                        return (
                          <Table.Tr key={monitor.id}>
                            <Table.Td>
                              <StatusDot state={dot.state} label={dot.label} />
                            </Table.Td>
                            <Table.Td>{monitor.name}</Table.Td>
                            <Table.Td>
                              <Badge variant="light" color="gray">
                                {KIND_LABEL[monitor.kind]}
                              </Badge>
                            </Table.Td>
                            <Table.Td>
                              <Text size="sm" ff="monospace">
                                {monitor.target}
                              </Text>
                            </Table.Td>
                            <Table.Td>
                              {monitor.latencyMs === null ? '—' : `${monitor.latencyMs} ms`}
                            </Table.Td>
                            <Table.Td>
                              <Text size="xs" c="dimmed">
                                {formatWhen(monitor.lastCheckedAt ?? undefined)}
                              </Text>
                            </Table.Td>
                            <Table.Td>
                              <Group justify="flex-end">
                                <Menu position="bottom-end" withArrow>
                                  <Menu.Target>
                                    <ActionIcon
                                      variant="subtle"
                                      aria-label={`Actions for ${monitor.name}`}
                                    >
                                      <IconDots size={16} />
                                    </ActionIcon>
                                  </Menu.Target>
                                  <Menu.Dropdown>
                                    <Menu.Item
                                      leftSection={<IconChartLine size={14} />}
                                      onClick={() => setHistoryId(monitor.id)}
                                    >
                                      History
                                    </Menu.Item>
                                    {canOperate ? (
                                      <Menu.Item
                                        leftSection={<IconRefresh size={14} />}
                                        onClick={() => checkMonitor.mutate(monitor.id)}
                                      >
                                        Check now
                                      </Menu.Item>
                                    ) : null}
                                    {canOperate ? (
                                      <>
                                        <Menu.Item
                                          leftSection={<IconPencil size={14} />}
                                          onClick={() => openMonitor(monitor)}
                                        >
                                          Edit
                                        </Menu.Item>
                                        <Menu.Item
                                          leftSection={
                                            monitor.enabled ? (
                                              <IconPlayerPause size={14} />
                                            ) : (
                                              <IconPlayerPlay size={14} />
                                            )
                                          }
                                          onClick={() =>
                                            updateMonitor.mutate({
                                              id: monitor.id,
                                              input: { enabled: !monitor.enabled },
                                            })
                                          }
                                        >
                                          {monitor.enabled ? 'Pause checks' : 'Resume checks'}
                                        </Menu.Item>
                                        <Menu.Divider />
                                        <Menu.Item
                                          color="red"
                                          leftSection={<IconTrash size={14} />}
                                          onClick={() => setPendingDelete(monitor)}
                                        >
                                          Delete
                                        </Menu.Item>
                                      </>
                                    ) : null}
                                  </Menu.Dropdown>
                                </Menu>
                              </Group>
                            </Table.Td>
                          </Table.Tr>
                        );
                      })}
                    </Table.Tbody>
                  </Table>
                </Table.ScrollContainer>
              ) : (
                <Stack align="center" gap={4} py="xl">
                  <IconActivity size={28} opacity={0.4} />
                  <Text size="sm" c="dimmed">
                    No checks yet.
                  </Text>
                  {canOperate ? (
                    <Button size="compact-sm" variant="default" onClick={() => openMonitor(null)}>
                      Add the first one
                    </Button>
                  ) : null}
                </Stack>
              )}
            </Card>
          </Tabs.Panel>

          <Tabs.Panel value="rules" pt="md">
            <Card withBorder radius="md" padding="md">
              <Group justify="space-between" mb="sm">
                <div>
                  <Text fw={600}>Alert rules</Text>
                  <Text size="xs" c="dimmed">
                    Checked every 30 seconds against the last reading. A rule fires once, after the
                    condition holds for its delay.
                  </Text>
                </div>
                {canAdmin ? (
                  <Button size="compact-sm" variant="default" onClick={() => openRule(null)}>
                    Add rule
                  </Button>
                ) : null}
              </Group>
              <Table.ScrollContainer minWidth={600}>
                <Table verticalSpacing="sm">
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>Metric</Table.Th>
                      <Table.Th>Fires when</Table.Th>
                      <Table.Th>After</Table.Th>
                      <Table.Th>Level</Table.Th>
                      <Table.Th>On</Table.Th>
                      <Table.Th>
                        <VisuallyHidden>Actions</VisuallyHidden>
                      </Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {(rules.data ?? []).map((rule) => (
                      <Table.Tr key={rule.id}>
                        <Table.Td>{METRIC_LABEL[rule.metric]}</Table.Td>
                        <Table.Td>
                          {rule.comparison === 'gt' ? 'Above' : 'Below'} {rule.threshold}
                          {METRIC_UNIT[rule.metric]}
                        </Table.Td>
                        <Table.Td>{Math.round(rule.forS / 60)} min</Table.Td>
                        <Table.Td>
                          <Badge variant="light" color={LEVEL_COLOR[rule.level]}>
                            {rule.level}
                          </Badge>
                        </Table.Td>
                        <Table.Td>
                          <Switch
                            checked={rule.enabled}
                            aria-label={`Enable the ${METRIC_LABEL[rule.metric]} rule`}
                            disabled={!canAdmin}
                            onChange={(event) =>
                              updateRule.mutate({
                                id: rule.id,
                                input: { enabled: event.currentTarget.checked },
                              })
                            }
                          />
                        </Table.Td>
                        <Table.Td>
                          {canAdmin ? (
                            <Group justify="flex-end">
                              <Tooltip label="Edit this rule">
                                <ActionIcon
                                  variant="subtle"
                                  aria-label={`Edit the ${METRIC_LABEL[rule.metric]} rule`}
                                  onClick={() => openRule(rule)}
                                >
                                  <IconPencil size={16} />
                                </ActionIcon>
                              </Tooltip>
                              <Tooltip label="Delete this rule">
                                <ActionIcon
                                  variant="subtle"
                                  color="red"
                                  aria-label={`Delete the ${METRIC_LABEL[rule.metric]} rule`}
                                  onClick={() => deleteRule.mutate(rule.id)}
                                >
                                  <IconTrash size={16} />
                                </ActionIcon>
                              </Tooltip>
                            </Group>
                          ) : null}
                        </Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              </Table.ScrollContainer>
            </Card>
          </Tabs.Panel>
        </Tabs>
      </Stack>

      <Modal
        closeButtonProps={{ 'aria-label': 'Close' }}
        opened={monitorModal}
        onClose={() => setMonitorModal(false)}
        title={editingMonitor ? `Edit ${editingMonitor.name}` : 'Add monitor'}
      >
        <Stack gap="sm">
          <TextInput
            label="Name"
            placeholder="Plex"
            value={draft.name}
            onChange={(event) => setDraft({ ...draft, name: event.currentTarget.value })}
            required
          />
          <Select
            label="What to check"
            data={Object.entries(KIND_LABEL).map(([value, label]) => ({ value, label }))}
            value={draft.kind}
            onChange={(value) => {
              if (!value) return;
              setDraft({ ...draft, kind: value as MonitorKind, target: '' });
            }}
          />
          <TextInput
            label="Target"
            description={KIND_HINT[draft.kind]}
            placeholder={draft.kind === 'http' ? 'https://example.lan' : ''}
            value={draft.target}
            onChange={(event) => setDraft({ ...draft, target: event.currentTarget.value })}
            required
          />
          <SimpleGrid cols={2}>
            <NumberInput
              label="Check every (seconds)"
              min={15}
              max={3600}
              value={draft.intervalS}
              onChange={(value) =>
                setDraft({ ...draft, intervalS: typeof value === 'number' ? value : 60 })
              }
            />
            <NumberInput
              label="Give up after (ms)"
              min={500}
              max={60_000}
              value={draft.timeoutMs}
              onChange={(value) =>
                setDraft({ ...draft, timeoutMs: typeof value === 'number' ? value : 5000 })
              }
            />
          </SimpleGrid>
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setMonitorModal(false)}>
              Cancel
            </Button>
            <Button
              onClick={saveMonitor}
              loading={createMonitor.isPending || updateMonitor.isPending}
              disabled={!draft.name.trim() || !draft.target.trim()}
            >
              {editingMonitor ? 'Save changes' : 'Add monitor'}
            </Button>
          </Group>
        </Stack>
      </Modal>

      <Modal
        closeButtonProps={{ 'aria-label': 'Close' }}
        opened={ruleModal}
        onClose={() => setRuleModal(false)}
        title={editingRule ? 'Edit alert rule' : 'Add alert rule'}
      >
        <Stack gap="sm">
          <Select
            label="Metric"
            data={Object.entries(METRIC_LABEL).map(([value, label]) => ({ value, label }))}
            value={ruleDraft.metric}
            onChange={(value) => {
              if (value) setRuleDraft({ ...ruleDraft, metric: value as AlertMetric });
            }}
          />
          <SimpleGrid cols={2}>
            <NumberInput
              label="When it is above"
              value={ruleDraft.threshold}
              onChange={(value) =>
                setRuleDraft({ ...ruleDraft, threshold: typeof value === 'number' ? value : 0 })
              }
            />
            <NumberInput
              label="For this many minutes"
              min={0}
              max={1440}
              value={ruleDraft.minutes}
              onChange={(value) =>
                setRuleDraft({ ...ruleDraft, minutes: typeof value === 'number' ? value : 5 })
              }
            />
          </SimpleGrid>
          <Select
            label="How urgent"
            data={['info', 'warning', 'critical']}
            value={ruleDraft.level}
            onChange={(value) => {
              if (value) setRuleDraft({ ...ruleDraft, level: value as AlertLevel });
            }}
          />
          <Switch
            label="On"
            checked={ruleDraft.enabled}
            onChange={(event) =>
              setRuleDraft({ ...ruleDraft, enabled: event.currentTarget.checked })
            }
          />
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setRuleModal(false)}>
              Cancel
            </Button>
            <Button onClick={saveRule} loading={createRule.isPending || updateRule.isPending}>
              {editingRule ? 'Save changes' : 'Add rule'}
            </Button>
          </Group>
        </Stack>
      </Modal>

      <Drawer
        closeButtonProps={{ 'aria-label': 'Close' }}
        opened={historyId !== null}
        onClose={() => setHistoryId(null)}
        title={monitors.data?.find((monitor) => monitor.id === historyId)?.name ?? 'Check history'}
        size="lg"
      >
        <Stack gap="md">
          {history.isLoading ? (
            <Loader role="status" aria-label="Loading history" />
          ) : events.length === 0 ? (
            <Text size="sm" c="dimmed">
              No checks recorded yet.
            </Text>
          ) : (
            <>
              <Card withBorder radius="md" padding="md">
                <Group justify="space-between" mb="xs">
                  <Text size="sm" fw={600}>
                    Answer time (ms)
                  </Text>
                  <SegmentedControl
                    size="xs"
                    value={historyRange}
                    onChange={(value) => setHistoryRange(value as '1h' | '24h')}
                    data={[
                      { label: '1 hour', value: '1h' },
                      { label: '24 hours', value: '24h' },
                    ]}
                  />
                </Group>
                <TimeChart
                  series={[
                    {
                      label: 'Answer time',
                      color: 'var(--mantine-color-blue-5)',
                      points: [...events]
                        .reverse()
                        .map((event) => ({ ts: event.ts, value: event.latencyMs })),
                    },
                  ]}
                  start={Date.now() - (historyRange === '1h' ? 3_600_000 : 86_400_000)}
                  end={Date.now()}
                  unit=" ms"
                  height={160}
                />
              </Card>
              <Table verticalSpacing="xs">
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>When</Table.Th>
                    <Table.Th>Result</Table.Th>
                    <Table.Th>Latency</Table.Th>
                    <Table.Th>Message</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {events.slice(0, 100).map((event) => (
                    <Table.Tr key={event.id}>
                      <Table.Td>
                        <Text size="xs">{formatWhen(event.ts)}</Text>
                      </Table.Td>
                      <Table.Td>
                        <Badge
                          size="xs"
                          variant="light"
                          color={event.status === 'up' ? 'green' : 'red'}
                        >
                          {event.status === 'up' ? 'Up' : 'Down'}
                        </Badge>
                      </Table.Td>
                      <Table.Td>
                        {event.latencyMs === null ? '—' : `${event.latencyMs} ms`}
                      </Table.Td>
                      <Table.Td>
                        <Text size="xs" c="dimmed">
                          {event.message ?? ''}
                        </Text>
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </>
          )}
        </Stack>
      </Drawer>

      <Modal
        closeButtonProps={{ 'aria-label': 'Close' }}
        opened={pendingDelete !== null}
        onClose={() => setPendingDelete(null)}
        title={`Delete ${pendingDelete?.name ?? ''}?`}
        size="sm"
      >
        <Stack gap="sm">
          <Text size="sm">
            The check and its history are removed. Nothing on the machine it checks is touched.
          </Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setPendingDelete(null)}>
              Keep it
            </Button>
            <Button
              color="red"
              onClick={() => {
                if (!pendingDelete) return;
                deleteMonitor.mutate(pendingDelete.id, {
                  onSuccess: () => setPendingDelete(null),
                  onError: (error) => say('That monitor was not deleted', error),
                });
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
