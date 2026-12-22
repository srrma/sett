/** /proc/uptime's first field, in whole seconds. */
export function parseUptime(text: string): number | null {
  const first = text.trim().split(/\s+/)[0];
  if (first === undefined) return null;
  const seconds = Number.parseFloat(first);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.floor(seconds);
}
