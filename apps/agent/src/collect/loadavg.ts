export type LoadAverage = { load1: number; load5: number; load15: number };

/** /proc/loadavg. Absent on some minimal kernels, so the caller may skip it. */
export function parseLoadavg(text: string): LoadAverage | null {
  const fields = text.trim().split(/\s+/);
  const [load1, load5, load15] = fields;
  if (load1 === undefined || load5 === undefined || load15 === undefined) return null;
  const values = [Number(load1), Number(load5), Number(load15)];
  if (values.some((value) => !Number.isFinite(value))) return null;
  return { load1: values[0] as number, load5: values[1] as number, load15: values[2] as number };
}
