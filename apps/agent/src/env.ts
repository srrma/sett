/**
 * A variable set to nothing is the same as one not set. The shipped env file
 * lists `HEARTH_HOST_PROC=` and `HEARTH_HOST_SYS=` on purpose, so they are easy
 * to fill in, and an empty value must not turn "/proc" into "" (which makes
 * every reading come back as zero or as not found).
 */
export function envValue(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function envOr(value: string | undefined, fallback: string): string {
  return envValue(value) ?? fallback;
}
