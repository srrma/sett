import { Group, Progress, Stack, Text } from '@mantine/core';

import { formatBytes, formatBytesPair, formatPercent } from '../format';
import { barPercent, barTone, type BarTone } from '../sparkline';

const TONE_COLOR: Record<BarTone, string> = {
  ok: 'blue',
  warning: 'yellow',
  danger: 'red',
};

/** The percentage is always written out, so the colour is not the only signal. */
export function UsageBar({
  label,
  used,
  total,
  detail,
}: {
  label: string;
  used: number | null;
  total: number | null;
  detail?: string;
}) {
  const known = used !== null && total !== null;
  const percent = known ? barPercent(used, total) : null;

  return (
    <Stack gap={4}>
      <Group justify="space-between" wrap="nowrap">
        <Text size="sm" fw={500}>
          {label}
        </Text>
        <Text size="sm" c="dimmed" style={{ fontVariantNumeric: 'tabular-nums' }}>
          {known ? formatBytesPair(used, total) : '—'}
        </Text>
      </Group>
      <Progress
        value={percent ?? 0}
        color={percent === null ? 'gray' : TONE_COLOR[barTone(percent)]}
        aria-label={
          percent === null
            ? `${label}: not measured yet`
            : `${label}, ${formatPercent(percent)} used`
        }
      />
      <Group justify="space-between" wrap="nowrap">
        <Text size="xs" c="dimmed">
          {percent === null ? 'Not measured yet' : `${formatPercent(percent)} used`}
        </Text>
        {detail ? (
          <Text size="xs" c="dimmed">
            {detail}
          </Text>
        ) : null}
      </Group>
    </Stack>
  );
}

export function diskDetail(readBps: number, writeBps: number): string {
  const read = formatBytes(readBps);
  const write = formatBytes(writeBps);
  if (readBps === 0 && writeBps === 0) return 'idle';
  return `reading ${read}/s, writing ${write}/s`;
}
