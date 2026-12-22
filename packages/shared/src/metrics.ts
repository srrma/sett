import { z } from 'zod';

/**
 * One sample of host health, produced by the agent, stored by core and rendered
 * by the UI. A figure that cannot be measured is `null` or absent and its name
 * appears in `unavailable`; it is never reported as zero.
 */
export const diskInfoSchema = z.object({
  mount: z.string(),
  fs: z.string(),
  total: z.number().nonnegative(),
  used: z.number().nonnegative(),
  pct: z.number().min(0).max(100),
  readBps: z.number().nonnegative(),
  writeBps: z.number().nonnegative(),
  rotational: z.boolean().optional(),
});

export const netIfaceSchema = z.object({
  name: z.string(),
  rxBps: z.number().nonnegative(),
  txBps: z.number().nonnegative(),
  up: z.boolean(),
  virtual: z.boolean(),
});

export const containerSampleSchema = z.object({
  id: z.string(),
  name: z.string(),
  cpuPct: z.number().nonnegative(),
  memUsed: z.number().nonnegative(),
  memLimit: z.number().nonnegative(),
  netRxBps: z.number().nonnegative(),
  netTxBps: z.number().nonnegative(),
});

export const metricSampleSchema = z
  .object({
    ts: z.number().int().nonnegative(),
    cpu: z.object({
      pct: z.number().min(0).max(100),
      perCore: z.array(z.number().min(0).max(100)).optional(),
      load1: z.number().optional(),
      load5: z.number().optional(),
      load15: z.number().optional(),
      cores: z.number().int().positive(),
    }),
    mem: z.object({
      used: z.number().nonnegative(),
      total: z.number().nonnegative(),
      available: z.number().nonnegative(),
      cached: z.number().nonnegative().optional(),
      pct: z.number().min(0).max(100),
    }),
    swap: z
      .object({
        used: z.number().nonnegative(),
        total: z.number().nonnegative(),
        pct: z.number().min(0).max(100).nullable(),
      })
      .nullable(),
    disk: z.array(diskInfoSchema),
    net: z.object({
      rxBps: z.number().nonnegative(),
      txBps: z.number().nonnegative(),
      interfaces: z.array(netIfaceSchema),
    }),
    uptimeSec: z.number().nonnegative(),
    tempC: z.number().nullable().optional(),
    containers: z.array(containerSampleSchema).optional(),
    unavailable: z.array(z.string()).optional(),
  })
  .superRefine((sample, ctx) => {
    const unavailable = sample.unavailable ?? [];
    if (unavailable.includes('swap') && sample.swap !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['swap'],
        message: 'swap is listed as unavailable but a value was sent',
      });
    }
    if (unavailable.includes('tempC') && sample.tempC != null) {
      ctx.addIssue({
        code: 'custom',
        path: ['tempC'],
        message: 'tempC is listed as unavailable but a value was sent',
      });
    }
  });

export type MetricSample = z.infer<typeof metricSampleSchema>;
export type DiskInfo = z.infer<typeof diskInfoSchema>;
export type NetIface = z.infer<typeof netIfaceSchema>;
export type ContainerSample = z.infer<typeof containerSampleSchema>;
