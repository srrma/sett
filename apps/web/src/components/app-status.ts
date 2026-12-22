import type { AppSummary } from '@hearth/shared';

import type { DotState } from './StatusDot';

/** Docker's four facts become one word, in the order the product defines. */
export function appStatus(app: AppSummary): { state: DotState; label?: string } {
  if (app.state === 'running') {
    if (app.health === 'unhealthy') {
      return { state: 'degraded', label: 'Not answering its health check' };
    }
    if (app.health === 'starting') return { state: 'starting' };
    return { state: 'running' };
  }
  if (app.state === 'restarting') return { state: 'restarting', label: 'Restarting (crash loop?)' };
  if (app.state === 'paused') return { state: 'paused' };
  if (app.state === 'exited' || app.state === 'dead') {
    if (typeof app.exitCode === 'number' && app.exitCode !== 0) {
      return { state: 'crashed', label: `Crashed (exit ${app.exitCode})` };
    }
    return { state: 'stopped' };
  }
  return { state: 'stopped', label: 'Not started' };
}
