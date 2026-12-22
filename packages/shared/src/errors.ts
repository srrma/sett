import { z } from 'zod';

/**
 * Every API failure is this shape: a machine code the client can branch on and
 * a sentence a person can read. `detail` and `requestId` are for the log.
 */
export const apiErrorSchema = z.object({
  error: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
    detail: z.string().optional(),
    requestId: z.string().optional(),
    // Structured fields for codes that carry them, e.g. PORT_IN_USE.
    port: z.number().int().positive().optional(),
    protocol: z.enum(['tcp', 'udp']).optional(),
    usedBy: z.string().nullable().optional(),
  }),
});

export type ApiErrorBody = z.infer<typeof apiErrorSchema>;
