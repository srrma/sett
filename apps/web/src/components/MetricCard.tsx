import { Card, Group, Table, Text, Tooltip } from '@mantine/core';

import { Sparkline } from './Sparkline';

export type MetricCardProps = {
  label: string;
  value: string;
  sub?: string;
  series?: number[];
  /** Set when the figure could not be measured here; the card shows "—" instead. */
  unavailableReason?: string;
};

export function MetricCard({ label, value, sub, series, unavailableReason }: MetricCardProps) {
  const unavailable = unavailableReason !== undefined;

  return (
    <Card withBorder padding="sm" radius="md">
      <Text size="xs" c="dimmed" tt="uppercase" fw={600}>
        {label}
      </Text>

      {unavailable ? (
        <Tooltip label={unavailableReason} multiline w={220}>
          <Text fz="xl" c="dimmed" aria-label={`${label}: ${unavailableReason}`}>
            —
          </Text>
        </Tooltip>
      ) : (
        <Group justify="space-between" align="flex-end" wrap="nowrap">
          <Text fz="xl" fw={600} style={{ fontVariantNumeric: 'tabular-nums' }}>
            {value}
          </Text>
          {series && series.length > 1 ? <Sparkline values={series} /> : null}
        </Group>
      )}

      {sub ? (
        <Text size="xs" c="dimmed">
          {sub}
        </Text>
      ) : null}

      {/* A picture of a trend is not readable to everyone: the same numbers
          stay one click away as a table. */}
      {series && series.length > 1 ? (
        <details>
          <summary>
            <Text component="span" size="xs" c="dimmed">
              Show data
            </Text>
          </summary>
          <Table mt={4} verticalSpacing={2}>
            <Table.Tbody>
              {series.slice(-10).map((point, index) => (
                <Table.Tr key={index}>
                  <Table.Td>
                    <Text size="xs" c="dimmed">
                      {series.length - Math.min(10, series.length) + index + 1}
                    </Text>
                  </Table.Td>
                  <Table.Td>
                    <Text size="xs">{Math.round(point * 10) / 10}</Text>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </details>
      ) : null}
    </Card>
  );
}
