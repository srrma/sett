import {
  Alert,
  Button,
  Card,
  Center,
  Code,
  Group,
  Loader,
  PasswordInput,
  Stack,
  Stepper,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useState, type FormEvent } from 'react';

import { apiGet, apiPost } from '../api/client';
import { useSetupStatus } from '../api/queries';

type Check = { id: string; label: string; ok: boolean; detail: string; fix?: string };

/**
 * First run: what Sett is, whether this machine can run it, and the account
 * that owns it. No telemetry prompt, no newsletter, no cloud.
 */
export function Setup() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const setup = useSetupStatus();

  const [step, setStep] = useState(0);
  const [checks, setChecks] = useState<Check[] | null>(null);
  const [checking, setChecking] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (setup.data && !setup.data.needsAdmin) void navigate({ to: '/' });
  }, [setup.data, navigate]);

  async function loadChecks(): Promise<void> {
    setChecking(true);
    try {
      const result = await apiGet<{ checks: Check[] }>('/setup/checks');
      setChecks(result.checks);
    } catch (error) {
      setChecks([
        {
          id: 'unreachable',
          label: 'This machine could not be checked',
          ok: false,
          detail: error instanceof Error ? error.message : 'Sett did not answer.',
          fix: 'You can still continue; most problems show up on the dashboard.',
        },
      ]);
    } finally {
      setChecking(false);
    }
  }

  useEffect(() => {
    if (step === 1 && checks === null && !checking) void loadChecks();
    // Load the checks once, when that step is opened.
  }, [step]);

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (password !== confirm) {
      setMessage('The two passwords are not the same.');
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      await apiPost('/setup/admin', { name, email, password });
      await queryClient.invalidateQueries({ queryKey: ['me'] });
      await queryClient.invalidateQueries({ queryKey: ['setup-status'] });
      void navigate({ to: '/' });
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Sett could not create your account.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Center mih="100vh" p="md">
      <Card withBorder radius="md" padding="lg" w={560}>
        <Stepper active={step} onStepClick={setStep} allowNextStepsSelect={step > 1}>
          <Stepper.Step label="Welcome" description="What this is">
            <Stack gap="sm" mt="md">
              <Title order={1} size="h3">
                Welcome to Sett
              </Title>
              <Text size="sm">
                Sett gives you one page for this homelab: the health of every machine, the Docker
                apps and game servers on them, and their logs and consoles.
              </Text>
              <Text size="sm">
                It runs on top of the Debian or Ubuntu system you already have. It does not install
                an operating system, touch your disks, or manage virtual machines. Removing it
                leaves your containers, Compose files and game data where they are.
              </Text>
              <Group justify="flex-end">
                <Button onClick={() => setStep(1)}>Get started</Button>
              </Group>
            </Stack>
          </Stepper.Step>

          <Stepper.Step label="Check the machine" description="Docker and disk">
            <Stack gap="sm" mt="md">
              <Title order={1} size="h3">
                Checking this machine
              </Title>
              {checks === null || checking ? (
                <Group gap="xs">
                  <Loader size="sm" role="status" aria-label="Checking the machine" />
                  <Text size="sm" c="dimmed">
                    Asking Docker and the disk…
                  </Text>
                </Group>
              ) : (
                <Stack gap="xs">
                  {checks.map((check) => (
                    <Card key={check.id} withBorder padding="sm" radius="md">
                      <Group gap="xs" wrap="nowrap" align="flex-start">
                        <Text size="sm" aria-hidden="true">
                          {check.ok ? '✓' : '!'}
                        </Text>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <Text size="sm" fw={500} c={check.ok ? undefined : 'orange'}>
                            {check.label}
                          </Text>
                          <Text size="xs" c="dimmed">
                            {check.detail}
                          </Text>
                          {check.fix ? (
                            <Code
                              block
                              mt={4}
                              style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
                            >
                              {check.fix}
                            </Code>
                          ) : null}
                        </div>
                      </Group>
                    </Card>
                  ))}
                </Stack>
              )}
              <Text size="xs" c="dimmed">
                A warning does not block you: Sett starts, and the dashboard says what is missing.
              </Text>
              <Group justify="space-between">
                <Button variant="default" onClick={() => setStep(0)}>
                  Back
                </Button>
                <Group gap="xs">
                  <Button variant="default" onClick={() => void loadChecks()} loading={checking}>
                    Check again
                  </Button>
                  <Button onClick={() => setStep(2)}>Continue</Button>
                </Group>
              </Group>
            </Stack>
          </Stepper.Step>

          <Stepper.Step label="Your account" description="The owner of this machine">
            <form onSubmit={submit}>
              <Stack gap="sm" mt="md">
                <Title order={1} size="h3">
                  Create your account
                </Title>
                <Text size="sm" c="dimmed">
                  This is the only account on this machine until you add more. There is no default
                  password, so choose one nobody else knows.
                </Text>

                {message ? (
                  <Alert color="red" title="That did not work">
                    {message}
                  </Alert>
                ) : null}

                <TextInput
                  label="Your name"
                  value={name}
                  onChange={(event) => setName(event.currentTarget.value)}
                  required
                />
                <TextInput
                  label="Email address"
                  description="You will sign in with this."
                  value={email}
                  onChange={(event) => setEmail(event.currentTarget.value)}
                  autoComplete="username"
                  required
                />
                <PasswordInput
                  label="Password"
                  description="At least 10 characters."
                  value={password}
                  onChange={(event) => setPassword(event.currentTarget.value)}
                  autoComplete="new-password"
                  required
                />
                <PasswordInput
                  label="Password again"
                  value={confirm}
                  onChange={(event) => setConfirm(event.currentTarget.value)}
                  autoComplete="new-password"
                  required
                />
                <Group justify="space-between">
                  <Button variant="default" onClick={() => setStep(1)}>
                    Back
                  </Button>
                  <Button type="submit" loading={busy}>
                    Create account and continue
                  </Button>
                </Group>
              </Stack>
            </form>
          </Stepper.Step>
        </Stepper>
      </Card>
    </Center>
  );
}
