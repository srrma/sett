/** Points for the sparkline: no axes, no labels, just the shape. */
export function sparklinePoints(
  values: number[],
  width: number,
  height: number,
  max = 100,
): string {
  if (values.length === 0) return '';
  const ceiling = Math.max(1, max);
  const stepX = values.length > 1 ? width / (values.length - 1) : 0;

  return values
    .map((value, index) => {
      const x = Math.round(index * stepX * 100) / 100;
      const clamped = Math.min(ceiling, Math.max(0, value));
      const y = Math.round((height - (clamped / ceiling) * height) * 100) / 100;
      return `${x},${y}`;
    })
    .join(' ');
}

/** A bar's width, clamped, so an over-100 measurement cannot overflow the card. */
export function barPercent(used: number | null, total: number | null): number {
  if (used === null || total === null || total <= 0) return 0;
  return Math.round(Math.min(100, Math.max(0, (used / total) * 100)) * 10) / 10;
}

export type BarTone = 'ok' | 'warning' | 'danger';

export function barTone(percent: number): BarTone {
  if (percent >= 95) return 'danger';
  if (percent >= 85) return 'warning';
  return 'ok';
}
