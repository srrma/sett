package core

import (
	"context"
	"io"
	"time"

	"github.com/srrma/sett/internal/agent/collect"
	"github.com/srrma/sett/internal/agent/docker"
	"github.com/srrma/sett/internal/agent/games"
	"github.com/srrma/sett/internal/wire"
)

// GameConfigRead is a config file as the agent read it: raw text plus the
// parsed document.
type GameConfigRead struct {
	Raw       string `json:"raw"`
	Document  any    `json:"document"`
	Truncated bool   `json:"truncated,omitempty"`
}

type DownloadHandlers struct {
	OnData  func(data []byte)
	OnEnd   func()
	OnError func(err error)
}

// AgentClient is one host's agent, however we reached it. The local host is an
// in-process implementation; a remote host is the same interface over the
// agent link. Feature code never asks which one it has.
type AgentClient interface {
	HostInfo(ctx context.Context) (wire.HostInfo, error)
	StatsOnce(ctx context.Context) (wire.MetricSample, error)
	Ping(ctx context.Context) (bool, string)
	DockerPing(ctx context.Context) (bool, string)
	ListApps(ctx context.Context) ([]docker.ContainerSummary, error)
	InspectApp(ctx context.Context, id string) (docker.ContainerDetail, error)
	StartApp(ctx context.Context, id string) error
	StopApp(ctx context.Context, id string, timeoutSeconds int) error
	RestartApp(ctx context.Context, id string, timeoutSeconds int) error
	PauseApp(ctx context.Context, id string) error
	UnpauseApp(ctx context.Context, id string) error
	RemoveApp(ctx context.Context, id string, force bool) error
	AppLogs(ctx context.Context, id string, tail int) ([]wire.AppLogLine, error)
	FollowAppLogs(ctx context.Context, id string, tail int, handlers docker.FollowHandlers) (docker.LogFollower, error)
	AppStats(ctx context.Context, id string) (docker.ContainerStat, error)
	OpenTerminalApp(ctx context.Context, id string, mode docker.TerminalMode, handlers docker.TerminalHandlers) (docker.TerminalSession, error)
	ListeningPorts(ctx context.Context) ([]wire.PortUse, error)
	// SendConsoleInput writes to a running container's attached stdin (the
	// stdin console mode).
	SendConsoleInput(ctx context.Context, id, data string) error
	// GameRcon runs one RCON command; the target is resolved by core and never
	// published.
	GameRcon(ctx context.Context, gameID, command string, target games.RconTarget) (string, error)
	// TagImage points a tag at an image already on the machine (rollback).
	TagImage(ctx context.Context, source, target string) error
	ImageDigest(ctx context.Context, image string) (*string, error)

	FsList(ctx context.Context, scope ScopeParam, path string) (wire.FileList, error)
	FsRead(ctx context.Context, scope ScopeParam, path string) (wire.FileContent, error)
	FsWrite(ctx context.Context, scope ScopeParam, path, content string, createBackup bool) (backupPath *string, err error)
	FsMkdir(ctx context.Context, scope ScopeParam, path string) error
	FsRename(ctx context.Context, scope ScopeParam, from, to string) error
	FsDelete(ctx context.Context, scope ScopeParam, path string) error
	FsZip(ctx context.Context, scope ScopeParam, path, to string) error
	FsUnzip(ctx context.Context, scope ScopeParam, path, to string) error
	GameConfigRead(ctx context.Context, scope ScopeParam, path, format string) (GameConfigRead, error)
	GameConfigWrite(ctx context.Context, scope ScopeParam, path, format string, values map[string]string, dataTarget string) error
	BackupCreate(ctx context.Context, gameID string) (path string, bytes int64, err error)
	BackupDelete(ctx context.Context, gameID, backupPath string) error
	BackupPrune(ctx context.Context, gameID string, keep int) ([]string, error)
	BackupRestore(ctx context.Context, gameID, backupPath string) (*string, error)
	// FsUpload streams a file into the game's data folder; the size, when known,
	// catches a short upload.
	FsUpload(ctx context.Context, scope ScopeParam, path string, body io.Reader, size int64) error
	// FsDownload streams a file out of the game's data folder.
	FsDownload(ctx context.Context, scope ScopeParam, path string, handlers DownloadHandlers) (stop func(), err error)
	// ComposeRun runs one Compose verb where the stack lives: locally, or on
	// the remote machine through its agent.
	ComposeRun(ctx context.Context, stackName, stackDir, composeFile, envFile string, args []string, timeout time.Duration) (docker.ComposeResult, error)
}

// ScopeParam names where a file operation may run. A request names a scope,
// never a path.
type ScopeParam struct {
	Kind      string `json:"kind"`
	GameID    string `json:"gameId,omitempty"`
	StackName string `json:"stackName,omitempty"`
	Sub       string `json:"sub,omitempty"`
}

func GameScope(gameID string) ScopeParam { return ScopeParam{Kind: "game", GameID: gameID} }

func StackScope(stackName string) ScopeParam {
	return ScopeParam{Kind: "stack", StackName: stackName, Sub: "."}
}

var _ = collect.HostMetadata{}
