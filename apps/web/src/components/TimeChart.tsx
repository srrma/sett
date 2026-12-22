import { Box, Group, Table, Text } from '@mantine/core';
import { useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';

export type TimePoint = { ts: number; value: number | null };
export type TimeSeries = { label: string; color: string; points: TimePoint[] };

const WIDTH = 800;
const PAD = { left: 44, right: 12, top: 10, bottom: 22 };

function niceMax(value: number): number {
  if (value <= 0) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 2, 2.5, 5, 10]) {
    if (value <= step * magnitude) return step * magnitude;
  }
  return 10 * magnitude;
}

function timeLabel(ts: number, rangeMs: number): string {
  const date = new Date(ts);
  if (rangeMs <= 24 * 60 * 60 * 1000) {
    return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }
  return date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

function fullLabel(ts: number): string {
  return new Date(ts).toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * A line over time, drawn by hand so the bundle stays small and the colours
 * come from the theme. It answers "what happened before" and "does it keep
 * happening": hover shows one moment, and the same numbers are in a table for
 * anyone who cannot read the drawing.
 */
export function TimeChart({
  series,
  start,
  end,
  height = 180,
  unit = '',
  yMax,
  formatValue = (value) => `${Math.round(value * 10) / 10}`,
}: {
  series: TimeSeries[];
  start: number;
  end: number;
  height?: number;
  unit?: string;
  /** Fixed top of the scale, e.g. 100 for a percentage. */
  yMax?: number;
  formatValue?: (value: number) => string;
}) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [hover, setHover] = useState<{ x: number; ts: number } | null>(null);
  // The nearest-point search needs oldest first, whatever the caller sends.
  const ordered = useMemo(
    () =>
      series.map((entry) => ({
        ...entry,
        points: [...entry.points].sort((a, b) => a.ts - b.ts),
      })),
    [series],
  );
  const span = Math.max(1, end - start);
  const innerWidth = WIDTH - PAD.left - PAD.right;
  const innerHeight = height - PAD.top - PAD.bottom;

  const top = useMemo(() => {
    const values = ordered.flatMap((entry) =>
      entry.points.map((point) => point.value).filter((value): value is number => value !== null),
    );
    if (yMax !== undefined) return yMax;
    return niceMax(values.length > 0 ? Math.max(...values) : 1);
  }, [ordered, yMax]);

  const x = (ts: number): number => PAD.left + ((ts - start) / span) * innerWidth;
  const y = (value: number): number => PAD.top + innerHeight - (value / top) * innerHeight;

  /** A gap (a null reading) breaks the line instead of drawing through it. */
  function pathOf(points: TimePoint[]): string {
    let path = '';
    let pen = false;
    for (const point of points) {
      if (point.value === null) {
        pen = false;
        continue;
      }
      const command = pen ? 'L' : 'M';
      path += `${command}${x(point.ts).toFixed(1)},${y(point.value).toFixed(1)} `;
      pen = true;
    }
    return path.trim();
  }

  const gridValues = [0, 0.25, 0.5, 0.75, 1].map((fraction) => fraction * top);
  const ticks = [0, 1 / 3, 2 / 3, 1].map((fraction) => start + fraction * span);
  const longest = ordered.reduce(
    (best, entry) => (entry.points.length > best.points.length ? entry : best),
    ordered[0] ?? { label: '', color: '', points: [] },
  );
  const tablePoints = longest.points.filter(
    (_, index) => index % Math.max(1, Math.ceil(longest.points.length / 16)) === 0,
  );

  /** The point closest in time; the samples are not evenly spaced. */
  function nearest(points: TimePoint[], ts: number): TimePoint | null {
    if (points.length === 0) return null;
    let low = 0;
    let high = points.length - 1;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((points[middle]?.ts ?? 0) < ts) low = middle + 1;
      else high = middle;
    }
    const after = points[low];
    const before = points[Math.max(0, low - 1)];
    if (!after) return before ?? null;
    if (!before) return after;
    return Math.abs(before.ts - ts) <= Math.abs(after.ts - ts) ? before : after;
  }

  function onMove(event: ReactPointerEvent<SVGSVGElement>): void {
    const box = boxRef.current;
    if (!box) return;
    const rect = box.getBoundingClientRect();
    // The crosshair sits under the cursor; the tooltip reads the nearest sample.
    const px = Math.min(
      WIDTH - PAD.right,
      Math.max(PAD.left, ((event.clientX - rect.left) / rect.width) * WIDTH),
    );
    setHover({ x: px, ts: start + ((px - PAD.left) / innerWidth) * span });
  }

  const nearestPoints = hover
    ? ordered.map((entry) => ({ entry, point: nearest(entry.points, hover.ts) }))
    : [];
  const hasData = ordered.some((entry) => entry.points.some((point) => point.value !== null));

  return (
    <Box>
      <Group gap="md" mb={4}>
        {series.map((entry) => (
          <Group key={entry.label} gap={6}>
            <span
              aria-hidden="true"
              style={{
                width: 10,
                height: 3,
                borderRadius: 2,
                background: entry.color,
                display: 'inline-block',
              }}
            />
            <Text size="xs" c="dimmed">
              {entry.label}
            </Text>
          </Group>
        ))}
      </Group>
      <Box ref={boxRef} style={{ position: 'relative' }}>
        <svg
          viewBox={`0 0 ${WIDTH} ${height}`}
          width="100%"
          height={height}
          role="img"
          aria-label={`${series.map((entry) => entry.label).join(' and ')} over time. The same numbers are in the table below.`}
          onPointerMove={onMove}
          onPointerLeave={() => setHover(null)}
          style={{ display: 'block', touchAction: 'pan-y' }}
        >
          {gridValues.map((value) => (
            <g key={value}>
              <line
                x1={PAD.left}
                x2={WIDTH - PAD.right}
                y1={y(value)}
                y2={y(value)}
                stroke="var(--mantine-color-default-border)"
                strokeWidth={1}
              />
              <text
                x={PAD.left - 6}
                y={y(value) + 4}
                textAnchor="end"
                fontSize={10}
                fill="var(--mantine-color-dimmed)"
              >
                {formatValue(value)}
              </text>
            </g>
          ))}
          {ticks.map((ts) => (
            <text
              key={ts}
              x={x(ts)}
              y={height - 6}
              textAnchor={
                ts === start ? 'start' : ts === ticks[ticks.length - 1] ? 'end' : 'middle'
              }
              fontSize={10}
              fill="var(--mantine-color-dimmed)"
            >
              {timeLabel(ts, span)}
            </text>
          ))}
          {series.map((entry) => (
            <path
              key={entry.label}
              d={pathOf(entry.points)}
              fill="none"
              stroke={entry.color}
              strokeWidth={1.8}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          ))}
          {hover ? (
            <g pointerEvents="none">
              <line
                x1={hover.x}
                x2={hover.x}
                y1={PAD.top}
                y2={height - PAD.bottom}
                stroke="var(--mantine-color-dimmed)"
                strokeDasharray="3 3"
              />
              {nearestPoints.map(({ entry, point }) =>
                point && point.value !== null ? (
                  <circle
                    key={entry.label}
                    cx={x(point.ts)}
                    cy={y(point.value)}
                    r={3}
                    fill={entry.color}
                  />
                ) : null,
              )}
            </g>
          ) : null}
        </svg>
        {hover ? (
          <Box
            style={{
              position: 'absolute',
              top: 4,
              left: `${Math.min(70, (hover.x / WIDTH) * 100)}%`,
              pointerEvents: 'none',
              background: 'var(--mantine-color-body)',
              border: '1px solid var(--mantine-color-default-border)',
              borderRadius: 6,
              padding: '4px 8px',
              boxShadow: 'var(--mantine-shadow-sm)',
            }}
          >
            <Text size="xs" c="dimmed">
              {fullLabel(
                nearestPoints.find((entry) => entry.point !== null)?.point?.ts ?? hover.ts,
              )}
            </Text>
            {nearestPoints.map(({ entry, point }) => (
              <Text key={entry.label} size="xs">
                {entry.label}:{' '}
                {point?.value === null || point?.value === undefined
                  ? 'no reading'
                  : `${formatValue(point.value)}${unit}`}
              </Text>
            ))}
          </Box>
        ) : null}
        {!hasData ? (
          <Text
            size="sm"
            c="dimmed"
            style={{
              position: 'absolute',
              inset: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            No readings in this range yet.
          </Text>
        ) : null}
      </Box>
      {hasData ? (
        <details>
          <summary>
            <Text component="span" size="xs" c="dimmed">
              Show data
            </Text>
          </summary>
          <Table mt={4} verticalSpacing={2}>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Time</Table.Th>
                {series.map((entry) => (
                  <Table.Th key={entry.label}>{entry.label}</Table.Th>
                ))}
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {tablePoints.map((point) => (
                <Table.Tr key={point.ts}>
                  <Table.Td>
                    <Text size="xs" c="dimmed">
                      {fullLabel(point.ts)}
                    </Text>
                  </Table.Td>
                  {series.map((entry) => {
                    const at = entry.points.findIndex((entryPoint) => entryPoint.ts === point.ts);
                    const value = at >= 0 ? entry.points[at]?.value : null;
                    return (
                      <Table.Td key={entry.label}>
                        <Text size="xs">
                          {value === null || value === undefined
                            ? '—'
                            : `${formatValue(value)}${unit}`}
                        </Text>
                      </Table.Td>
                    );
                  })}
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </details>
      ) : null}
    </Box>
  );
}
