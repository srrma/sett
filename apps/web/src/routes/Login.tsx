import {
  Alert,
  Button,
  Card,
  Center,
  PasswordInput,
  Stack,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useState, type FormEvent } from 'react';

import { apiPost } from '../api/client';
import { useMe, useSetupStatus } from '../api/queries';

export function Login() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const setup = useSetupStatus();
  const me = useMe();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (setup.data?.needsAdmin) void navigate({ to: '/setup' });
  }, [setup.data?.needsAdmin, navigate]);

  useEffect(() => {
    if (me.data) void navigate({ to: '/' });
  }, [me.data, navigate]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      await apiPost('/auth/login', { email, password });
      await queryClient.invalidateQueries({ queryKey: ['me'] });
      void navigate({ to: '/' });
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : 'Hearth could not sign you in. Try again.',
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Center mih="100vh" p="md">
      <Card withBorder radius="md" padding="lg" w={380}>
        <form onSubmit={submit}>
          <Stack gap="sm">
            <Title order={1} size="h3">
              Sign in to Hearth
            </Title>
            <Text size="sm" c="dimmed">
              Use the account you created when you set Hearth up.
            </Text>

            {message ? (
              <Alert color="red" title="That did not work">
                {message}
              </Alert>
            ) : null}

            <TextInput
              label="Email address"
              value={email}
              onChange={(event) => setEmail(event.currentTarget.value)}
              autoComplete="username"
              required
            />
            <PasswordInput
              label="Password"
              value={password}
              onChange={(event) => setPassword(event.currentTarget.value)}
              autoComplete="current-password"
              required
            />
            <Button type="submit" loading={busy} fullWidth>
              Sign in
            </Button>
          </Stack>
        </form>
      </Card>
    </Center>
  );
}
