/**
 * Temperature. Each thermal zone exposes its reading in millidegrees; the
 * hottest real zone wins. A virtual machine usually exposes nothing at all, and
 * that is a legitimate answer: `null` plus `unavailable`, never 0 °C.
 */
export function parseThermalZones(zones: { name: string; content: string }[]): number | null {
  const readings: number[] = [];

  for (const zone of zones) {
    const raw = Number.parseInt(zone.content.trim(), 10);
    if (!Number.isFinite(raw)) continue;
    const celsius = raw / 1000;
    // 0 and absurd values are sensors that are present but not wired up.
    if (celsius > 0 && celsius < 150) readings.push(celsius);
  }

  if (readings.length === 0) return null;
  return Math.round(Math.max(...readings) * 10) / 10;
}
