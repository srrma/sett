import {
  Alert,
  Box,
  Button,
  Card,
  Checkbox,
  Group,
  Loader,
  SegmentedControl,
  Stack,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useState, type FormEvent } from 'react';

import type { CreateStackResponse } from '@sett/shared';

import { useCreateStack, useMe, useSetupStatus } from '../api/queries';
import { Editor } from '../components/Editor';
import { JobProgress } from '../components/JobProgress';
import { Shell } from '../components/Shell';
import { useSelectedHost } from '../host-context';
import { STACK_TEMPLATES, templateById, type StackTemplate } from '../stack-catalogue';
import { AppCatalogue } from '../components/AppCatalogue';
import { AppIcon } from '../components/AppIcon';

type Source = 'template' | 'empty';

export function NewStack() {
  const navigate = useNavigate();
  const setup = useSetupStatus();
  const me = useMe();
  const { localHost: host } = useSelectedHost();
  const create = useCreateStack();

  const [source, setSource] = useState<Source>('template');
  const [templateId, setTemplateId] = useState<string | null>(STACK_TEMPLATES[0]?.id ?? null);
  const [name, setName] = useState(STACK_TEMPLATES[0]?.name ?? '');
  const [compose, setCompose] = useState(STACK_TEMPLATES[0]?.compose ?? '');
  const [env, setEnv] = useState('');
  const [start, setStart] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreateStackResponse | null>(null);
  const [catalogue, setCatalogue] = useState(false);

  useEffect(() => {
    if (setup.data?.needsAdmin) {
      void navigate({ to: '/setup' });
      return;
    }
    if (me.isError) void navigate({ to: '/login' });
  }, [setup.data?.needsAdmin, me.isError, navigate]);

  const canOperate = me.data?.permissions.canOperate ?? false;
  const template = templateById(templateId) ?? STACK_TEMPLATES[0] ?? null;

  function applyTemplate(next: StackTemplate): void {
    setTemplateId(next.id);
    setName(next.name);
    setCompose(next.compose);
    setEnv(next.env ? next.env() : '');
  }

  function changeSource(next: Source): void {
    setSource(next);
    setError(null);
    if (next === 'template' && template) {
      applyTemplate(template);
    } else if (next === 'empty') {
      // Truly empty: a pasted file belongs here as much as a typed one.
      setCompose('');
      setName((current) => current || 'my-stack');
      setEnv('');
    }
  }

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    setError(null);
    if (!host) {
      setError('This machine is not ready yet. Reload the page in a moment.');
      return;
    }
    if (!compose.trim()) {
      setError('Add a compose file before saving the stack.');
      return;
    }
    try {
      const result = await create.mutateAsync({
        hostId: host.id,
        input: {
          name: name.trim(),
          compose,
          ...(env.trim().length > 0 ? { env } : {}),
          start,
        },
      });
      setCreated(result);
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : 'Sett could not create that stack. Check the compose file and try again.',
      );
    }
  }

  if (setup.isLoading || me.isLoading) {
    return (
      <Shell>
        <Group justify="center" py="xl">
          <Loader role="status" aria-label="Loading the new stack form" />
        </Group>
      </Shell>
    );
  }

  if (!canOperate) {
    return (
      <Shell>
        <Button component={Link} to="/stacks" variant="subtle" size="compact-sm" w="fit-content">
          ← All stacks
        </Button>
        <Alert color="yellow" title="This account cannot add stacks" mt="md">
          An operator or administrator can add a stack on this machine.
        </Alert>
      </Shell>
    );
  }

  if (created) {
    return (
      <Shell>
        <Stack gap="md" maw={1200} w="100%" mx="auto">
          <Button component={Link} to="/stacks" variant="subtle" size="compact-sm" w="fit-content">
            ← All stacks
          </Button>
          <Title order={2}>{created.stack.name} is saved</Title>
          <Card withBorder radius="md" padding="md">
            {created.jobId ? (
              <>
                <Text fw={600} mb="sm">
                  Starting the stack
                </Text>
                <JobProgress jobId={created.jobId} />
              </>
            ) : (
              <Text size="sm">
                The stack is saved and ready. Use Start on its page when you want to run it.
              </Text>
            )}
          </Card>
          <Group>
            <Button
              onClick={() =>
                void navigate({ to: '/stacks/$stackId', params: { stackId: created.stack.id } })
              }
            >
              Open {created.stack.name}
            </Button>
            <Button component={Link} to="/stacks" variant="default">
              Back to stacks
            </Button>
          </Group>
        </Stack>
      </Shell>
    );
  }

  return (
    <Shell>
      <Stack gap="md" maw={1200} w="100%" mx="auto">
        <Button component={Link} to="/stacks" variant="subtle" size="compact-sm" w="fit-content">
          ← All stacks
        </Button>
        <Title order={2}>New stack</Title>
        <Text size="sm" c="dimmed">
          A stack is a group of containers described by a Compose file. Pick a starting point, check
          the file, and Sett validates it before saving.
        </Text>

        {error ? (
          <Alert color="red" title="That stack was not saved">
            {error}
          </Alert>
        ) : null}

        <form onSubmit={(event) => void submit(event)}>
          <Stack gap="md">
            <Card withBorder radius="md" padding="md">
              <Stack gap="sm">
                <SegmentedControl
                  value={source}
                  onChange={(value) => changeSource(value as Source)}
                  data={[
                    { label: 'From a template', value: 'template' },
                    { label: 'Start empty', value: 'empty' },
                  ]}
                />
                {source === 'template' ? (
                  <Card withBorder radius="md" padding="sm">
                    <Group justify="space-between" wrap="wrap" gap="sm">
                      <Group gap="sm" wrap="nowrap">
                        <Box style={{ color: 'var(--mantine-primary-color-light-color)' }}>
                          <AppIcon id={template?.id ?? ''} fallback={template?.icon ?? 'box'} />
                        </Box>
                        <div>
                          <Text size="sm" fw={600}>
                            {template?.label ?? 'No app chosen'}
                          </Text>
                          <Text size="xs" c="dimmed">
                            {template?.description}
                          </Text>
                        </div>
                      </Group>
                      <Button variant="default" onClick={() => setCatalogue(true)}>
                        Browse catalogue
                      </Button>
                    </Group>
                    {template?.overlap ? (
                      <Alert color="yellow" title="Sett already does this" mt="sm">
                        {template.overlap}
                      </Alert>
                    ) : null}
                  </Card>
                ) : null}
                <TextInput
                  label="Stack name"
                  description="Lowercase letters, numbers, dashes or underscores."
                  value={name}
                  onChange={(event) => setName(event.currentTarget.value)}
                  required
                />
              </Stack>
            </Card>

            <Card withBorder radius="md" padding="md">
              <Editor
                label="compose.yaml"
                language="yaml"
                value={compose}
                onChange={setCompose}
                readOnly={false}
                height={420}
              />
              {source === 'empty' ? (
                <Text size="xs" c="dimmed" mt="xs">
                  Paste a Compose file here, or write one. Sett checks it with Compose before
                  keeping it.
                </Text>
              ) : null}
            </Card>

            <Card withBorder radius="md" padding="md">
              <Editor
                label=".env (optional)"
                language="env"
                value={env}
                onChange={setEnv}
                readOnly={false}
                height={200}
              />
              <Text size="xs" c="dimmed" mt="xs">
                One KEY=value per line. Values are hidden on the stack page after saving.
              </Text>
            </Card>

            <Group justify="space-between">
              <Checkbox
                checked={start}
                onChange={(event) => setStart(event.currentTarget.checked)}
                label="Start it as soon as it is saved"
              />
              <Button type="submit" loading={create.isPending}>
                Save stack
              </Button>
            </Group>
          </Stack>
        </form>
      </Stack>
      <AppCatalogue
        opened={catalogue}
        onClose={() => setCatalogue(false)}
        onPick={(picked) => applyTemplate(picked)}
      />
    </Shell>
  );
}
