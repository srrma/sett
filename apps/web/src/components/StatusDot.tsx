import { Group, Text } from '@mantine/core';

/** Every status carries a word as well as a colour, so colour is never the only signal. */
export type DotState =
  | 'online'
  | 'degraded'
  | 'offline'
  | 'unknown'
  | 'running'
  | 'starting'
  | 'paused'
  | 'restarting'
  | 'stopped'
  | 'crashed';

const APPEARANCE: Record<DotState, { color: string; word: string }> = {
  online: { color: 'green', word: 'Working' },
  running: { color: 'green', word: 'Running' },
  starting: { color: 'blue', word: 'Starting' },
  paused: { color: 'gray', word: 'Paused' },
  restarting: { color: 'yellow', word: 'Restarting' },
  degraded: { color: 'yellow', word: 'Needs attention' },
  unknown: { color: 'gray', word: 'Not known yet' },
  offline: { color: 'gray', word: 'Offline' },
  stopped: { color: 'gray', word: 'Stopped' },
  crashed: { color: 'red', word: 'Crashed' },
};

export function StatusDot({ state, label }: { state: DotState; label?: string }) {
  const { color, word } = APPEARANCE[state];
  const text = label ?? word;

  return (
    <Group gap={6} wrap="nowrap" aria-label={text}>
      <span
        aria-hidden="true"
        style={{
          width: 10,
          height: 10,
          borderRadius: '50%',
          flex: '0 0 auto',
          background: `var(--mantine-color-${color}-6)`,
        }}
      />
      <Text size="sm">{text}</Text>
    </Group>
  );
}
