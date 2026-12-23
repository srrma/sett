import {
  Alert,
  Button,
  Card,
  Checkbox,
  Group,
  NumberInput,
  Select,
  SimpleGrid,
  Stack,
  Stepper,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';

import type { CreateGameResponse, TemplateSummary } from '@sett/shared';

import { useCreateGame, useGameTemplates, useMe, useSetupStatus } from '../api/queries';
import { JobProgress } from '../components/JobProgress';
import { Shell } from '../components/Shell';
import { useSelectedHost } from '../host-context';

type Answers = Record<string, string | number | boolean>;

function defaultAnswersFor(template: TemplateSummary): Answers {
  const answers: Answers = {};
  for (const answer of template.answers) answers[answer.key] = answer.default;
  return answers;
}

/** One field per template answer, so a game's own settings are asked, not assumed. */
function AnswerInput({
  answer,
  value,
  onChange,
}: {
  answer: TemplateSummary['answers'][number];
  value: string | number | boolean | undefined;
  onChange: (value: string | number | boolean) => void;
}) {
  if (answer.type === 'number') {
    return (
      <NumberInput
        label={answer.label}
        value={typeof value === 'number' ? value : Number(value ?? answer.default)}
        min={answer.min}
        max={answer.max}
        onChange={(next) => onChange(typeof next === 'number' ? next : answer.default)}
      />
    );
  }
  if (answer.type === 'boolean') {
    return (
      <Checkbox
        label={answer.label}
        checked={value === true}
        onChange={(event) => onChange(event.currentTarget.checked)}
      />
    );
  }
  if (answer.type === 'select') {
    return (
      <Select
        label={answer.label}
        data={answer.options}
        value={String(value ?? answer.default)}
        onChange={(next) => onChange(next ?? answer.default)}
      />
    );
  }
  return (
    <TextInput
      label={answer.label}
      value={String(value ?? '')}
      minLength={answer.type === 'text' ? answer.minLength : undefined}
      maxLength={answer.type === 'text' ? answer.maxLength : undefined}
      required={answer.type === 'text' && answer.minLength !== undefined}
      placeholder={answer.type === 'timezone' ? 'Etc/UTC' : undefined}
      onChange={(event) => onChange(event.currentTarget.value)}
    />
  );
}

export function NewGame() {
  const navigate = useNavigate();
  const setup = useSetupStatus();
  const me = useMe();
  const { localHost: host } = useSelectedHost();
  const templates = useGameTemplates();
  const create = useCreateGame();

  const [step, setStep] = useState(0);
  const [name, setName] = useState('');
  const [templateId, setTemplateId] = useState<string | null>(null);
  const [memoryMb, setMemoryMb] = useState<number>(4096);
  const [cpus, setCpus] = useState<number>(2);
  const [gamePort, setGamePort] = useState<number>(25565);
  const [eula, setEula] = useState(false);
  const [answers, setAnswers] = useState<Answers>({});
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreateGameResponse | null>(null);

  useEffect(() => {
    if (setup.data?.needsAdmin) {
      void navigate({ to: '/setup' });
      return;
    }
    if (me.isError) void navigate({ to: '/login' });
  }, [setup.data?.needsAdmin, me.isError, navigate]);

  const template = templates.data?.find((entry) => entry.id === templateId) ?? null;
  useEffect(() => {
    if (!template) return;
    setMemoryMb(template.memory.defaultMb);
    setGamePort(template.ports[0]?.container ?? 25565);
    setAnswers(defaultAnswersFor(template));
  }, [template]);

  const canOperate = me.data?.permissions.canOperate ?? false;

  async function submit(): Promise<void> {
    setError(null);
    if (!host) {
      setError('This machine is not ready yet. Reload the page in a moment.');
      return;
    }
    if (!template) {
      setError('Choose a game first.');
      return;
    }
    if (!eula) {
      setError('Tick the box to accept the game maker’s licence before creating the server.');
      return;
    }
    try {
      const result = await create.mutateAsync({
        hostId: host.id,
        input: {
          templateId: template.id,
          displayName: name.trim(),
          answers,
          limits: { cpus, memoryMb },
          gamePort,
          eulaAccepted: true,
        },
      });
      setCreated(result);
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : 'Sett could not create that game server. Check the settings and try again.',
      );
    }
  }

  if (!canOperate && !me.isLoading) {
    return (
      <Shell>
        <Button component={Link} to="/games" variant="subtle" size="compact-sm" w="fit-content">
          ← All games
        </Button>
        <Alert color="yellow" title="This account cannot add game servers" mt="md">
          An operator or administrator can create a game server on this machine.
        </Alert>
      </Shell>
    );
  }

  if (created) {
    return (
      <Shell>
        <Stack gap="md" maw={1200} w="100%" mx="auto">
          <Button component={Link} to="/games" variant="subtle" size="compact-sm" w="fit-content">
            ← All games
          </Button>
          <Title order={2}>{name} is starting</Title>
          <Card withBorder radius="md" padding="md">
            {created.jobId ? (
              <>
                <Text fw={600} mb="sm">
                  First start can take about {template?.firstStartSeconds ?? 60} seconds
                </Text>
                <Text size="sm" c="dimmed" mb="sm">
                  Sett is downloading the game and creating the world. Keep this page open to watch
                  it, or come back to the server page in a minute.
                </Text>
                <JobProgress jobId={created.jobId} />
              </>
            ) : (
              <Text size="sm">The server is saved and starts with its first command.</Text>
            )}
          </Card>
          <Group>
            <Button
              onClick={() =>
                void navigate({ to: '/games/$gameId', params: { gameId: created.gameId } })
              }
            >
              Open {name}
            </Button>
            <Button component={Link} to="/games" variant="default">
              Back to games
            </Button>
          </Group>
        </Stack>
      </Shell>
    );
  }

  return (
    <Shell>
      <Stack gap="md" maw={1200} w="100%" mx="auto">
        <Button component={Link} to="/games" variant="subtle" size="compact-sm" w="fit-content">
          ← All games
        </Button>
        <Title order={2}>New game server</Title>

        {error ? (
          <Alert color="red" title="That game server was not created">
            {error}
          </Alert>
        ) : null}

        <Stepper active={step} onStepClick={setStep} allowNextStepsSelect={false}>
          <Stepper.Step label="Name" description="What it is called">
            <Card withBorder radius="md" padding="md" mt="md">
              <TextInput
                label="Server name"
                description="Shown in the game list and on this page. Players see it too."
                placeholder="Family server"
                value={name}
                onChange={(event) => setName(event.currentTarget.value)}
                maxLength={60}
                required
              />
            </Card>
          </Stepper.Step>

          <Stepper.Step label="Game" description="What to run">
            <Card withBorder radius="md" padding="md" mt="md">
              <Select
                label="Game"
                placeholder="Choose a game"
                value={templateId}
                onChange={setTemplateId}
                data={(templates.data ?? []).map((entry) => ({
                  value: entry.id,
                  label: entry.name,
                }))}
                description={template?.blurb}
              />
              {template ? (
                <Stack gap="xs" mt="md">
                  <Text size="sm" fw={500}>
                    What you get
                  </Text>
                  {template.install === 'manual' ? (
                    <Text size="xs" c="orange">
                      This game needs a one-time install step the first time it starts.
                    </Text>
                  ) : null}
                  {template.notes.map((note) => (
                    <Text key={note} size="xs" c="dimmed">
                      {note}
                    </Text>
                  ))}
                </Stack>
              ) : null}
              {template && template.answers.length > 0 ? (
                <Stack gap="sm" mt="md">
                  <Text size="sm" fw={500}>
                    {template.name} settings
                  </Text>
                  <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm">
                    {template.answers.map((answer) => (
                      <AnswerInput
                        key={answer.key}
                        answer={answer}
                        value={answers[answer.key]}
                        onChange={(value) =>
                          setAnswers((current) => ({ ...current, [answer.key]: value }))
                        }
                      />
                    ))}
                  </SimpleGrid>
                </Stack>
              ) : null}
            </Card>
          </Stepper.Step>

          <Stepper.Step label="Power" description="Memory and CPU">
            <Card withBorder radius="md" padding="md" mt="md">
              <SimpleGrid cols={{ base: 1, sm: 2 }}>
                <NumberInput
                  label="Memory (MB)"
                  description={`At least ${template?.memory.minMb ?? 1024} MB. ${template?.memory.recommendedMb ?? 6144} MB is a comfortable default.`}
                  value={memoryMb}
                  onChange={(value) => setMemoryMb(typeof value === 'number' ? value : 0)}
                  min={template?.memory.minMb ?? 1024}
                  max={262144}
                  step={512}
                />
                <NumberInput
                  label="CPU cores"
                  description="Half steps are allowed. Leave room for the rest of the machine."
                  value={cpus}
                  onChange={(value) => setCpus(typeof value === 'number' ? value : 1)}
                  min={0.5}
                  max={64}
                  step={0.5}
                />
              </SimpleGrid>
              {template ? (
                <Text size="xs" c="dimmed" mt="sm">
                  {Math.max(1, Math.round((memoryMb - template.memory.heapOverheadMb) / 1024))} GB
                  for the game
                  {template.memory.heapOverheadMb > 0
                    ? `, ${Math.round(template.memory.heapOverheadMb / 1024)} GB for the runtime and the operating system`
                    : ''}
                  .
                </Text>
              ) : null}
            </Card>
          </Stepper.Step>

          <Stepper.Step label="Port" description="Where players connect">
            <Card withBorder radius="md" padding="md" mt="md">
              <NumberInput
                label="Game port"
                description="Players connect to this port on this machine. The default is right unless something else already uses it."
                value={gamePort}
                onChange={(value) => setGamePort(typeof value === 'number' ? value : 25565)}
                min={1}
                max={65535}
              />
            </Card>
          </Stepper.Step>

          <Stepper.Step label="Start" description="Licence and summary">
            <Card withBorder radius="md" padding="md" mt="md">
              <Checkbox
                checked={eula}
                onChange={(event) => setEula(event.currentTarget.checked)}
                label="I accept the game maker's licence (EULA)"
                description="Sett sets the licence flag for you because you agreed here. Without this agreement the server cannot run."
              />
              <Stack gap={6} mt="md">
                <Group justify="space-between">
                  <Text size="sm" c="dimmed">
                    Name
                  </Text>
                  <Text size="sm" fw={500}>
                    {name || 'Not set'}
                  </Text>
                </Group>
                <Group justify="space-between">
                  <Text size="sm" c="dimmed">
                    Game
                  </Text>
                  <Text size="sm" fw={500}>
                    {template?.name ?? 'Not chosen'}
                  </Text>
                </Group>
                <Group justify="space-between">
                  <Text size="sm" c="dimmed">
                    Memory and CPU
                  </Text>
                  <Text size="sm" fw={500}>
                    {memoryMb} MB · {cpus} cores
                  </Text>
                </Group>
                <Group justify="space-between">
                  <Text size="sm" c="dimmed">
                    Port
                  </Text>
                  <Text size="sm" fw={500}>
                    {gamePort}
                  </Text>
                </Group>
              </Stack>
            </Card>
          </Stepper.Step>
        </Stepper>

        <Group justify="space-between">
          <Button variant="default" disabled={step === 0} onClick={() => setStep(step - 1)}>
            Back
          </Button>
          {step < 4 ? (
            <Button
              onClick={() => setStep(step + 1)}
              disabled={(step === 0 && !name.trim()) || (step === 1 && templateId === null)}
            >
              Next
            </Button>
          ) : (
            <Button
              onClick={() => void submit()}
              loading={create.isPending}
              disabled={!eula || !templateId || !name.trim()}
            >
              Create server
            </Button>
          )}
        </Group>
      </Stack>
    </Shell>
  );
}
