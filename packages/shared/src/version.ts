/**
 * One release tag covers core, agent and web, so a single version number is
 * authoritative. The agent protocol has its own major, which is what the two
 * ends compare before they talk.
 */
export const VERSION = '0.1.0';

export const AGENT_PROTOCOL = 1 as const;
