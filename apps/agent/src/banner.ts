import { AGENT_PROTOCOL, VERSION } from '@hearth/shared';

export function agentBanner(): string {
  return `hearth-agent ${VERSION} (agent protocol ${AGENT_PROTOCOL})`;
}
