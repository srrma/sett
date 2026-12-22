import type {
  ContainerDetail,
  ContainerStat,
  ContainerSummary,
  FollowHandlers,
  LogFollower,
  LogOptions,
  TerminalHandlers,
  TerminalMode,
  TerminalSession,
} from '@hearth/agent/docker';
import type {
  AppLogLine,
  FileContent,
  FileList,
  HostInfo,
  MetricSample,
  PortUse,
} from '@hearth/shared';

/** A config file as the agent read it: raw text plus the parsed document. */
export type GameConfigRead = {
  raw: string;
  document: unknown;
  /** True when the agent stopped reading before the end of a large file. */
  truncated?: boolean;
};

/**
 * One host's agent, however we reached it. The local host is an in-process
 * implementation; a remote host is the same interface over the agent link.
 * Feature code never asks which one it has.
 */
export interface AgentClient {
  hostInfo(): Promise<HostInfo>;
  statsOnce(): Promise<MetricSample>;
  ping(): Promise<{ ok: boolean; error?: string }>;
  dockerPing(): Promise<{ ok: boolean; error?: string }>;
  listApps(): Promise<ContainerSummary[]>;
  inspectApp(id: string): Promise<ContainerDetail>;
  startApp(id: string): Promise<void>;
  stopApp(id: string, timeoutSeconds: number): Promise<void>;
  restartApp(id: string, timeoutSeconds: number): Promise<void>;
  pauseApp(id: string): Promise<void>;
  unpauseApp(id: string): Promise<void>;
  removeApp(id: string, force: boolean): Promise<void>;
  appLogs(id: string, options?: LogOptions): Promise<AppLogLine[]>;
  followAppLogs(id: string, options: LogOptions, handlers: FollowHandlers): Promise<LogFollower>;
  appStats(id: string): Promise<ContainerStat>;
  openTerminalApp(
    id: string,
    mode: TerminalMode,
    handlers: TerminalHandlers,
  ): Promise<TerminalSession>;
  listeningPorts(): Promise<PortUse[]>;
  /** Write to a running container's attached stdin (the stdin console mode). */
  sendConsoleInput(id: string, data: string): Promise<void>;
  /** One RCON command; the target is resolved by core and never published. */
  gameRcon(gameId: string, command: string, target: unknown): Promise<string>;
  /** Point a tag at an image already on the machine (the rollback path). */
  tagImage(source: string, target: string): Promise<void>;
  imageDigest(image: string): Promise<string | null>;
  fsList(scope: unknown, path: string): Promise<FileList>;
  fsRead(scope: unknown, path: string): Promise<FileContent>;
  fsWrite(
    scope: unknown,
    path: string,
    content: string,
    createBackup: boolean,
  ): Promise<{ ok: boolean; backupPath?: string }>;
  fsMkdir(scope: unknown, path: string): Promise<{ ok: boolean }>;
  fsRename(scope: unknown, from: string, to: string): Promise<{ ok: boolean }>;
  fsDelete(scope: unknown, path: string): Promise<{ ok: boolean }>;
  fsZip(scope: unknown, path: string, to: string): Promise<{ ok: boolean }>;
  fsUnzip(scope: unknown, path: string, to: string): Promise<{ ok: boolean }>;
  gameConfigRead(scope: unknown, path: string, format: string): Promise<GameConfigRead>;
  gameConfigWrite(
    scope: unknown,
    path: string,
    format: string,
    values: Record<string, string>,
  ): Promise<{ ok: boolean }>;
  backupCreate(gameId: string): Promise<{ path: string; bytes: number }>;
  backupDelete(gameId: string, backupPath: string): Promise<void>;
  backupPrune(gameId: string, keep: number): Promise<string[]>;
  backupRestore(gameId: string, backupPath: string): Promise<{ previousDataPath: string | null }>;
  /** Stream a file into the game's data folder; the size, when known, catches a short upload. */
  fsUpload(
    scope: unknown,
    path: string,
    body: AsyncIterable<Uint8Array>,
    size?: number,
  ): Promise<{ ok: boolean }>;
  /** Stream a file out of the game's data folder. */
  fsDownload(
    scope: unknown,
    path: string,
    handlers: { onData(data: Buffer): void; onEnd(): void; onError(error: unknown): void },
  ): Promise<{ stop(): void }>;
}
