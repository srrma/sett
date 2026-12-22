import { Alert, Badge, Box, Group, List, Progress, Stack, Text } from '@mantine/core';
import { useQueryClient } from '@tanstack/react-query';
import type { Job } from '@hearth/shared';
import { useEffect, useRef } from 'react';

import { useEventBus } from '../hooks/useEventBus';
import { useJob } from '../api/queries';

const PHASES: Record<string, string[]> = {
  'stack.deploy': ['Check the stack files', 'Start the services', 'Refresh the app list'],
  'stack.pull': ['Download the images', 'Finish'],
  'stack.update': ['Download the images', 'Recreate the services', 'Refresh the app list'],
  'stack.up': ['Start the services', 'Refresh the app list'],
  'stack.down': ['Stop the services', 'Refresh the app list'],
  'stack.restart': ['Restart the services'],
  'stack.update-service': ['Download the image', 'Recreate the service', 'Refresh the app list'],
};

function phasesFor(job: Job): string[] {
  return PHASES[job.kind] ?? ['Working', 'Finish'];
}

export function JobProgress({ jobId, onDone }: { jobId: string; onDone?: (job: Job) => void }) {
  const queryClient = useQueryClient();
  const job = useJob(jobId);
  const notified = useRef<string | null>(null);
  const jobIdRef = useRef(jobId);
  jobIdRef.current = jobId;

  useEventBus({
    topics: ['job'],
    onEvent: (event) => {
      if (event.type === 'job' && event.jobId === jobIdRef.current) {
        void queryClient.invalidateQueries({ queryKey: ['job', jobIdRef.current] });
      }
    },
  });

  useEffect(() => {
    notified.current = null;
  }, [jobId]);

  const data = job.data;
  useEffect(() => {
    if (!data || data.state === 'running') return;
    if (notified.current === data.id) return;
    notified.current = data.id;
    onDone?.(data);
  }, [data, onDone]);

  if (job.isLoading) {
    return (
      <Box>
        <Progress value={10} striped animated aria-label="Starting the job" />
        <Text size="xs" c="dimmed" mt={4}>
          Starting…
        </Text>
      </Box>
    );
  }

  if (job.isError || !data) {
    return (
      <Alert color="yellow" title="The job status could not be loaded">
        {job.error instanceof Error
          ? job.error.message
          : 'It may have finished before Hearth restarted. The stack page shows the current state.'}
      </Alert>
    );
  }

  const phases = phasesFor(data);
  const currentPhase =
    data.state === 'done'
      ? phases.length
      : Math.min(phases.length - 1, Math.floor(data.progress * phases.length));

  return (
    <Stack gap="xs">
      <Group justify="space-between" gap="sm" aria-live="polite">
        <Group gap="xs">
          <Badge
            size="sm"
            variant="light"
            color={data.state === 'done' ? 'green' : data.state === 'failed' ? 'red' : 'blue'}
          >
            {data.state === 'done' ? 'Finished' : data.state === 'failed' ? 'Failed' : 'Working…'}
          </Badge>
          <Text size="sm" c="dimmed">
            {data.kind.replace('stack.', 'Stack ')}
          </Text>
        </Group>
        <Text size="xs" c="dimmed">
          {Math.round(data.progress * 100)}%
        </Text>
      </Group>

      <Progress
        value={data.progress * 100}
        color={data.state === 'failed' ? 'red' : data.state === 'done' ? 'green' : 'blue'}
        aria-label={`Job progress, ${Math.round(data.progress * 100)}%`}
      />

      <List size="sm" spacing={2}>
        {phases.map((phase, index) => {
          const done = data.state === 'done' || index < currentPhase;
          const active = data.state === 'running' && index === currentPhase;
          const failed = data.state === 'failed' && index === currentPhase;
          return (
            <List.Item
              key={phase}
              icon={
                <Text size="sm" aria-hidden="true">
                  {done ? '✓' : failed ? '✗' : active ? '•' : '·'}
                </Text>
              }
            >
              <Text size="sm" c={done || active || failed ? undefined : 'dimmed'}>
                {phase}
              </Text>
            </List.Item>
          );
        })}
      </List>

      {data.error ? (
        <Alert color="red" title="That did not finish">
          {data.error}
        </Alert>
      ) : null}

      {data.log.length > 0 ? (
        <Box
          style={{
            background: '#111418',
            color: '#e6e9ee',
            borderRadius: 8,
            padding: 8,
            maxHeight: 180,
            overflowY: 'auto',
          }}
          aria-label="Job log"
        >
          <pre
            style={{
              margin: 0,
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              fontSize: 12,
              whiteSpace: 'pre-wrap',
            }}
          >
            {data.log.join('\n')}
          </pre>
        </Box>
      ) : null}
    </Stack>
  );
}
