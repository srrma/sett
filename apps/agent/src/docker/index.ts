export {
  clampTail,
  createDockerClient,
  type DockerClient,
  type DockerOptions,
  type FollowHandlers,
  type LogFollower,
  type LogOptions,
} from './client.js';
export {
  createChannelMux,
  openTerminalSession,
  sanitizeAttachInput,
  type TerminalHandlers,
  type TerminalMode,
  type TerminalSession,
} from './attach.js';
export {
  composeArgs,
  createComposeRunner,
  type ComposeResult,
  type ComposeRunner,
  type ComposeSpec,
} from './compose.js';
export { demuxDockerLog, createLogDecoder } from './demux.js';
export {
  mapDetail,
  mapLimits,
  mapPortsFromList,
  mapStats,
  mapSummary,
  parseHealth,
  parseState,
  redactEnv,
  type ContainerDetail,
  type ContainerStat,
  type ContainerSummary,
  type EnvEntry,
  type MountInfo,
  type RawContainer,
  type RawStats,
} from './map.js';
