import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { envOr } from '../env.js';

/**
 * Inside the Core container, /proc and /sys are mounted from the host under a
 * prefix. Reading them through these two functions is what makes the dashboard
 * report the machine rather than the container.
 */
export function procRoot(): string {
  return envOr(process.env.HEARTH_HOST_PROC, '/proc');
}

export function sysRoot(): string {
  return envOr(process.env.HEARTH_HOST_SYS, '/sys');
}

export function procPath(...parts: string[]): string {
  return join(procRoot(), ...parts);
}

export function sysPath(...parts: string[]): string {
  return join(sysRoot(), ...parts);
}

export function readText(path: string): string {
  return readFileSync(path, 'utf8');
}

export function listDir(path: string): string[] {
  return readdirSync(path);
}
