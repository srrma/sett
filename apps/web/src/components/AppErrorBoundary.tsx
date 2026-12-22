import { Button, Stack, Text, Title } from '@mantine/core';
import { Component, type ErrorInfo, type ReactNode } from 'react';

/**
 * A render error in one page must not leave a blank white tab. The technical
 * message goes to the console; the person gets a sentence and a reload.
 */
export class AppErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error('The page failed to render', error, info.componentStack);
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <Stack align="center" justify="center" mih="100vh" gap="sm" p="xl">
        <Title order={1} size="h3">
          This page could not be shown
        </Title>
        <Text size="sm" c="dimmed" ta="center" maw={480}>
          Something went wrong while drawing it. Reloading usually brings it back, and nothing on
          your machine was changed.
        </Text>
        <Button onClick={() => window.location.reload()}>Reload the page</Button>
      </Stack>
    );
  }
}
