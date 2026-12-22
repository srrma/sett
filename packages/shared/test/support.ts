import { expect } from 'vitest';
import type { z } from 'zod';

/**
 * A contract test: the value survives a trip through JSON and the schema, and
 * comes back identical. Anything the schema silently renames or drops fails.
 */
export function expectRoundTrip<S extends z.ZodType>(schema: S, value: z.infer<S>): void {
  const wire = JSON.parse(JSON.stringify(value)) as unknown;
  const parsed = schema.parse(wire);
  expect(parsed).toEqual(value);
  expect(schema.parse(parsed)).toEqual(value);
}
