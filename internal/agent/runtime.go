package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/srrma/sett/internal/agent/collect"
	"github.com/srrma/sett/internal/agent/docker"
	"github.com/srrma/sett/internal/agent/files"
	"github.com/srrma/sett/internal/agent/fsguard"
	"github.com/srrma/sett/internal/agent/games"
	"github.com/srrma/sett/internal/agent/rpc"
	"github.com/srrma/sett/internal/wire"
)

// Runtime answers the methods a remote agent serves. One runtime lives per
// socket, so timers and streams stop when that connection ends.
type Runtime struct {
	collector    collect.Collector
	docker       *docker.Client
	ports        func() []wire.PortUse
	stacksDir    string
	dataDir      string
	stackForGame func(gameID string) (string, bool)

	mu       sync.Mutex
	metadata *wire.HostInfo

	handlersOnce sync.Once
	handlers     map[string]rpc.Handler
}

type RuntimeOptions struct {
	Collector      collect.Collector
	Docker         *docker.Client
	ListeningPorts func() []wire.PortUse
	StacksDir      string
	DataDir        string
	StackForGame   func(gameID string) (string, bool)
}

func NewRuntime(options RuntimeOptions) *Runtime {
	if options.ListeningPorts == nil {
		options.ListeningPorts = func() []wire.PortUse { return nil }
	}
	if options.StackForGame == nil {
		options.StackForGame = func(string) (string, bool) { return "", false }
	}
	return &Runtime{
		collector: options.Collector, docker: options.Docker, ports: options.ListeningPorts,
		stacksDir: options.StacksDir, dataDir: options.DataDir, stackForGame: options.StackForGame,
	}
}

// LongRunning methods keep a channel or stream open past the request timeout.
func LongRunning() map[string]bool {
	return map[string]bool{
		"apps.logs": true, "apps.attach": true, "apps.exec": true,
		"host.stats": true, "apps.stats": true,
		"fs.upload": true, "fs.download": true, "stack.compose": true,
	}
}

func (r *Runtime) Metadata(ctx context.Context) (wire.HostInfo, error) {
	r.mu.Lock()
	cached := r.metadata
	r.mu.Unlock()
	if cached != nil {
		return *cached, nil
	}
	base, err := r.collector.Metadata(ctx)
	if err != nil {
		return wire.HostInfo{}, err
	}
	dockerVersion := detectDockerVersion(ctx)
	if base.DockerVersion == "" {
		base.DockerVersion = dockerVersion
	}
	if base.ComposeVersion == "" {
		base.ComposeVersion = detectComposeVersion(ctx)
	}
	r.mu.Lock()
	r.metadata = &base
	r.mu.Unlock()
	return base, nil
}

func detectDockerVersion(ctx context.Context) string {
	out, err := exec.CommandContext(ctx, "docker", "version", "--format", "{{.Server.Version}}").Output()
	if err != nil {
		return ""
	}
	return strings.TrimPrefix(strings.TrimSpace(string(out)), "v")
}

func detectComposeVersion(ctx context.Context) string {
	// shortcut: the Compose version comes from the CLI, so the container
	// install leaves it blank; revisit if the daemon exposes it.
	out, err := exec.CommandContext(ctx, "docker", "compose", "version", "--short").Output()
	if err != nil {
		return ""
	}
	return strings.TrimPrefix(strings.TrimSpace(string(out)), "v")
}

type ScopeParam struct {
	Kind      string `json:"kind"`
	GameID    string `json:"gameId"`
	StackName string `json:"stackName"`
	Sub       string `json:"sub"`
}

// stackNamePattern is the shape of a stack folder name, the same rule the
// stack service enforces before a name becomes a path.
func stackNamePattern(name string) bool {
	if name == "" || len(name) > 63 {
		return false
	}
	for i, r := range name {
		ok := r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '_' || r == '-'
		if i == 0 && !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9') {
			return false
		}
		if !ok {
			return false
		}
	}
	return true
}

func (r *Runtime) scopeRoot(scope ScopeParam) (string, error) {
	if scope.Kind == "game" {
		name, ok := r.stackForGame(scope.GameID)
		if !ok {
			name = scope.StackName
		}
		if !stackNamePattern(name) {
			return "", &fsguard.ForbiddenPathError{Message: "That game is not on this machine."}
		}
		root := filepath.Join(r.stacksDir, name, "data")
		if _, err := filepath.EvalSymlinks(root); err != nil {
			return "", &fsguard.ForbiddenPathError{Message: "That folder is not on this machine."}
		}
		return root, nil
	}
	if !stackNamePattern(scope.StackName) {
		return "", &fsguard.ForbiddenPathError{}
	}
	if scope.Sub != "" && scope.Sub != "." {
		return "", &fsguard.ForbiddenPathError{}
	}
	root := filepath.Join(r.stacksDir, scope.StackName)
	if _, err := filepath.EvalSymlinks(root); err != nil {
		return "", &fsguard.ForbiddenPathError{Message: "That folder is not on this machine."}
	}
	return root, nil
}

func decodeParams[T any](params json.RawMessage) (T, error) {
	var value T
	if len(params) == 0 || string(params) == "null" {
		return value, nil
	}
	if err := json.Unmarshal(params, &value); err != nil {
		return value, rpc.Fail(rpc.InvalidParams, "That request is not shaped right.")
	}
	return value, nil
}

func requiredString(value string, name string) error {
	if value == "" {
		return rpc.Fail(rpc.InvalidParams, name+" is required.")
	}
	return nil
}

func fileFailure(err error) error {
	var failure *rpc.Failure
	if errors.As(err, &failure) {
		return failure
	}
	var fileErr *files.FileOperationError
	if errors.As(err, &fileErr) {
		return rpc.Fail(fileErr.Code, fileErr.Message)
	}
	var forbidden *fsguard.ForbiddenPathError
	if errors.As(err, &forbidden) {
		return rpc.Fail(rpc.Forbidden, forbidden.Error())
	}
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return rpc.Fail(rpc.NotFound, "Nothing is there with that name.")
	case errors.Is(err, fs.ErrExist):
		return rpc.Fail(rpc.Conflict, "Something is already there with that name.")
	case errors.Is(err, fs.ErrPermission):
		return rpc.Fail(rpc.UpstreamFailure, "Sett is not allowed to change that. Check who owns it.")
	case errors.Is(err, syscall.ENOTEMPTY):
		return rpc.Fail(rpc.Conflict, "That folder is not empty.")
	case errors.Is(err, syscall.EISDIR):
		return rpc.Fail(rpc.UpstreamFailure, "That is a folder, not a file.")
	case errors.Is(err, syscall.ENOTDIR):
		return rpc.Fail(rpc.UpstreamFailure, "That is a file, not a folder.")
	case errors.Is(err, syscall.ENOSPC):
		return rpc.Fail(rpc.UpstreamFailure, "The disk is full.")
	case errors.Is(err, syscall.EBUSY), errors.Is(err, syscall.ETXTBSY):
		return rpc.Fail(rpc.UpstreamFailure, "That file is busy right now. Try again in a moment.")
	case errors.Is(err, syscall.ENAMETOOLONG):
		return rpc.Fail(rpc.InvalidParams, "That name is too long.")
	}
	return rpc.Fail(rpc.UpstreamFailure,
		"The file could not be changed. Try again; if it keeps happening, check the log.")
}

func fileOp[T any](run func() (T, error)) (T, error) {
	value, err := run()
	if err != nil {
		return value, fileFailure(err)
	}
	return value, nil
}

// openScope opens the confined root for a request scope.
func (r *Runtime) openScope(scope ScopeParam) (*fsguard.Scope, error) {
	root, err := r.scopeRoot(scope)
	if err != nil {
		return nil, err
	}
	return fsguard.OpenScope(root)
}

type fileParams struct {
	Scope        ScopeParam `json:"scope"`
	Path         *string    `json:"path"`
	MaxBytes     int64      `json:"maxBytes"`
	Content      *string    `json:"content"`
	CreateBackup bool       `json:"createBackup"`
	To           string     `json:"to"`
	Format       string     `json:"format"`
}

func (p fileParams) rel() string {
	if p.Path == nil {
		return ""
	}
	return *p.Path
}

type idParams struct {
	ID             string `json:"id"`
	TimeoutSeconds int    `json:"timeoutSeconds"`
	Force          bool   `json:"force"`
	Once           bool   `json:"once"`
	IntervalMs     int    `json:"intervalMs"`
	Tail           int    `json:"tail"`
	Follow         *bool  `json:"follow"`
}

func (r *Runtime) Handlers() map[string]rpc.Handler {
	r.handlersOnce.Do(func() { r.handlers = r.buildHandlers() })
	return r.handlers
}

func (r *Runtime) buildHandlers() map[string]rpc.Handler {
	return map[string]rpc.Handler{
		"host.info": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			return r.Metadata(ctx.Ctx)
		},
		"host.statsOnce": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			return r.collector.Collect(ctx.Ctx)
		},
		"host.stats": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			values, err := decodeParams[struct {
				IntervalMs int `json:"intervalMs"`
			}](params)
			if err != nil {
				return nil, err
			}
			interval := values.IntervalMs
			if interval <= 0 {
				interval = 10_000
			}
			go pushLoop(ctx.Ctx, time.Duration(interval)*time.Millisecond, func() (any, error) {
				return r.collector.Collect(ctx.Ctx)
			}, func(sample any) {
				ctx.Notify("host.stats", map[string]any{"sample": sample})
			})
			return map[string]any{"ok": true}, nil
		},
		"docker.ping": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			ok, message := r.docker.Ping(ctx.Ctx)
			return map[string]any{"ok": ok, "error": message}, nil
		},
		"apps.list": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			return r.docker.List(ctx.Ctx)
		},
		"apps.inspect": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			values, err := decodeParams[idParams](params)
			if err != nil {
				return nil, err
			}
			if err := requiredString(values.ID, "An app id"); err != nil {
				return nil, err
			}
			return r.docker.Inspect(ctx.Ctx, values.ID)
		},
		"apps.start": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			return r.appAction(ctx, params, func(id string, _ idParams) error { return r.docker.Start(ctx.Ctx, id) }, "running")
		},
		"apps.stop": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			return r.appAction(ctx, params, func(id string, values idParams) error {
				timeout := values.TimeoutSeconds
				if timeout == 0 {
					timeout = 10
				}
				return r.docker.Stop(ctx.Ctx, id, timeout)
			}, "exited")
		},
		"apps.restart": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			return r.appAction(ctx, params, func(id string, values idParams) error {
				timeout := values.TimeoutSeconds
				if timeout == 0 {
					timeout = 10
				}
				return r.docker.Restart(ctx.Ctx, id, timeout)
			}, "running")
		},
		"apps.pause": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			return r.appAction(ctx, params, func(id string, _ idParams) error { return r.docker.Pause(ctx.Ctx, id) }, "paused")
		},
		"apps.unpause": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			return r.appAction(ctx, params, func(id string, _ idParams) error { return r.docker.Unpause(ctx.Ctx, id) }, "running")
		},
		"apps.remove": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			values, err := decodeParams[idParams](params)
			if err != nil {
				return nil, err
			}
			if err := requiredString(values.ID, "An app id"); err != nil {
				return nil, err
			}
			if err := r.docker.Remove(ctx.Ctx, values.ID, values.Force); err != nil {
				return nil, err
			}
			return map[string]any{"ok": true}, nil
		},
		"apps.update": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			return nil, rpc.Fail(rpc.UpstreamFailure, "Updating an app is not available from this agent yet.")
		},
		"apps.stats": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			values, err := decodeParams[idParams](params)
			if err != nil {
				return nil, err
			}
			if err := requiredString(values.ID, "An app id"); err != nil {
				return nil, err
			}
			if values.Once {
				return r.docker.StatsOnce(ctx.Ctx, values.ID)
			}
			interval := values.IntervalMs
			if interval <= 0 {
				interval = 2000
			}
			go pushLoop(ctx.Ctx, time.Duration(interval)*time.Millisecond, func() (any, error) {
				return r.docker.StatsOnce(ctx.Ctx, values.ID)
			}, func(stat any) {
				ctx.Notify("apps.stats", map[string]any{"id": values.ID, "stat": stat})
			})
			return map[string]any{"ok": true}, nil
		},
		"apps.logs": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			return r.appsLogs(ctx, params)
		},
		"apps.attach": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			return r.openTerminal(ctx, params, docker.TerminalAttach)
		},
		"apps.exec": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			return r.openTerminal(ctx, params, docker.TerminalExec)
		},
		"fs.list": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			return fileOp(func() (any, error) {
				values, err := decodeParams[fileParams](params)
				if err != nil {
					return nil, err
				}
				scope, err := r.openScope(values.Scope)
				if err != nil {
					return nil, err
				}
				defer scope.Close()
				entries, err := files.List(scope, values.rel())
				if err != nil {
					return nil, err
				}
				return map[string]any{"path": values.rel(), "entries": entries}, nil
			})
		},
		"fs.read": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			return fileOp(func() (any, error) {
				values, err := decodeParams[fileParams](params)
				if err != nil {
					return nil, err
				}
				scope, err := r.openScope(values.Scope)
				if err != nil {
					return nil, err
				}
				defer scope.Close()
				return files.Read(scope, values.rel(), values.MaxBytes)
			})
		},
		"fs.write": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			return fileOp(func() (any, error) {
				values, err := decodeParams[fileParams](params)
				if err != nil {
					return nil, err
				}
				if values.Content == nil {
					return nil, rpc.Fail(rpc.InvalidParams, "content is required.")
				}
				scope, err := r.openScope(values.Scope)
				if err != nil {
					return nil, err
				}
				defer scope.Close()
				backup, err := files.Write(scope, values.rel(), *values.Content, values.CreateBackup)
				if err != nil {
					return nil, err
				}
				result := map[string]any{"ok": true}
				if backup != nil {
					result["backupPath"] = *backup
				}
				return result, nil
			})
		},
		"fs.mkdir": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			return fileOp(func() (any, error) {
				values, err := decodeParams[fileParams](params)
				if err != nil {
					return nil, err
				}
				scope, err := r.openScope(values.Scope)
				if err != nil {
					return nil, err
				}
				defer scope.Close()
				if err := files.Mkdir(scope, values.rel()); err != nil {
					return nil, err
				}
				return map[string]any{"ok": true}, nil
			})
		},
		"fs.rename": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			return fileOp(func() (any, error) {
				values, err := decodeParams[fileParams](params)
				if err != nil {
					return nil, err
				}
				scope, err := r.openScope(values.Scope)
				if err != nil {
					return nil, err
				}
				defer scope.Close()
				if err := files.Rename(scope, values.rel(), values.To); err != nil {
					return nil, err
				}
				return map[string]any{"ok": true}, nil
			})
		},
		"fs.delete": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			return fileOp(func() (any, error) {
				values, err := decodeParams[fileParams](params)
				if err != nil {
					return nil, err
				}
				scope, err := r.openScope(values.Scope)
				if err != nil {
					return nil, err
				}
				defer scope.Close()
				if err := files.Remove(scope, values.rel()); err != nil {
					return nil, err
				}
				return map[string]any{"ok": true}, nil
			})
		},
		"fs.stat": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			return fileOp(func() (any, error) {
				values, err := decodeParams[fileParams](params)
				if err != nil {
					return nil, err
				}
				scope, err := r.openScope(values.Scope)
				if err != nil {
					return nil, err
				}
				defer scope.Close()
				name, err := scope.Rel(values.rel())
				if err != nil {
					return nil, err
				}
				info, err := scope.OS().Stat(name)
				if err != nil {
					return nil, err
				}
				kind := "other"
				if info.IsDir() {
					kind = "dir"
				} else if info.Mode().IsRegular() {
					kind = "file"
				}
				mtime := info.ModTime().UnixMilli()
				if mtime < 0 {
					mtime = 0
				}
				return map[string]any{
					"type": kind, "size": info.Size(), "mtime": mtime, "mode": uint32(info.Mode()),
				}, nil
			})
		},
		"fs.zip": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			return fileOp(func() (any, error) {
				values, err := decodeParams[fileParams](params)
				if err != nil {
					return nil, err
				}
				scope, err := r.openScope(values.Scope)
				if err != nil {
					return nil, err
				}
				defer scope.Close()
				if err := files.ZipDir(scope, values.rel(), values.To); err != nil {
					return nil, err
				}
				return map[string]any{"ok": true}, nil
			})
		},
		"fs.unzip": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			return fileOp(func() (any, error) {
				values, err := decodeParams[fileParams](params)
				if err != nil {
					return nil, err
				}
				scope, err := r.openScope(values.Scope)
				if err != nil {
					return nil, err
				}
				defer scope.Close()
				if err := files.Unzip(scope, values.rel(), values.To); err != nil {
					return nil, err
				}
				return map[string]any{"ok": true}, nil
			})
		},
		"fs.download": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			return r.download(ctx, params)
		},
		"fs.upload": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			return r.upload(ctx, params)
		},
		"images.digest": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			values, err := decodeParams[struct {
				Image string `json:"image"`
			}](params)
			if err != nil {
				return nil, err
			}
			if err := requiredString(values.Image, "image"); err != nil {
				return nil, err
			}
			return map[string]any{"digest": r.docker.ImageDigest(ctx.Ctx, values.Image)}, nil
		},
		"images.tag": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			values, err := decodeParams[struct {
				Source string `json:"source"`
				Target string `json:"target"`
			}](params)
			if err != nil {
				return nil, err
			}
			if err := requiredString(values.Source, "source"); err != nil {
				return nil, err
			}
			if err := requiredString(values.Target, "target"); err != nil {
				return nil, err
			}
			if err := r.docker.TagImage(ctx.Ctx, values.Source, values.Target); err != nil {
				return nil, err
			}
			return map[string]any{"ok": true}, nil
		},
		"game.rcon": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			values, err := decodeParams[struct {
				Command string           `json:"command"`
				Target  games.RconTarget `json:"target"`
			}](params)
			if err != nil {
				return nil, err
			}
			if err := requiredString(values.Command, "command"); err != nil {
				return nil, err
			}
			if values.Target.Transport == "" {
				return nil, rpc.Fail(rpc.InvalidParams, "A console target is required.")
			}
			output, err := games.RconWithRetry(ctx.Ctx, values.Target, values.Command, nil)
			if err != nil {
				return nil, err
			}
			return map[string]any{"output": output}, nil
		},
		"game.config.read": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			return r.configRead(params)
		},
		"game.config.write": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			return r.configWrite(ctx.Ctx, params)
		},
		"backup.create": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			values, err := decodeParams[struct {
				GameID string `json:"gameId"`
			}](params)
			if err != nil {
				return nil, err
			}
			if err := requiredString(values.GameID, "gameId"); err != nil {
				return nil, err
			}
			source, err := r.scopeRoot(ScopeParam{Kind: "game", GameID: values.GameID})
			if err != nil {
				return nil, err
			}
			result, err := games.CreateBackup(r.dataDir, values.GameID, source, nil)
			if err != nil {
				var disk *games.InsufficientDiskError
				if errors.As(err, &disk) {
					return nil, rpc.Fail(rpc.InsufficientDisk, disk.Error())
				}
				return nil, err
			}
			return map[string]any{"path": result.Path, "bytes": result.Bytes}, nil
		},
		"backup.list": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			values, err := decodeParams[struct {
				GameID string `json:"gameId"`
			}](params)
			if err != nil {
				return nil, err
			}
			if err := requiredString(values.GameID, "gameId"); err != nil {
				return nil, err
			}
			backups, err := games.ListBackupFiles(r.dataDir, values.GameID)
			if err != nil {
				return nil, err
			}
			return map[string]any{"backups": backups}, nil
		},
		"backup.prune": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			values, err := decodeParams[struct {
				GameID string `json:"gameId"`
				Keep   int    `json:"keep"`
			}](params)
			if err != nil {
				return nil, err
			}
			if err := requiredString(values.GameID, "gameId"); err != nil {
				return nil, err
			}
			if values.Keep == 0 {
				values.Keep = 3
			}
			removed, err := games.PruneBackups(r.dataDir, values.GameID, values.Keep)
			if err != nil {
				return nil, err
			}
			return map[string]any{"removed": removed}, nil
		},
		"backup.delete": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			values, err := decodeParams[struct {
				GameID     string `json:"gameId"`
				BackupPath string `json:"backupPath"`
			}](params)
			if err != nil {
				return nil, err
			}
			if err := requiredString(values.GameID, "gameId"); err != nil {
				return nil, err
			}
			if err := requiredString(values.BackupPath, "backupPath"); err != nil {
				return nil, err
			}
			if err := games.DeleteBackupFile(r.dataDir, values.GameID, values.BackupPath); err != nil {
				return nil, err
			}
			return map[string]any{"ok": true}, nil
		},
		"backup.restore": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			return r.restoreBackup(params)
		},
		"stack.compose": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			values, err := decodeParams[struct {
				StackName   string   `json:"stackName"`
				StackDir    string   `json:"stackDir"`
				ComposeFile string   `json:"composeFile"`
				EnvFile     string   `json:"envFile"`
				Args        []string `json:"args"`
				TimeoutMs   int      `json:"timeoutMs"`
			}](params)
			if err != nil {
				return nil, err
			}
			if values.StackName == "" || values.StackDir == "" || values.ComposeFile == "" || len(values.Args) == 0 {
				return nil, rpc.Fail(rpc.InvalidParams, "A stack, a folder, a compose file and a command are required.")
			}
			// The folder and the files stay inside this agent's stacks root:
			// a remote caller names a stack, never a path of its choosing.
			root, err := filepath.Abs(r.stacksDir)
			if err != nil {
				return nil, err
			}
			dir, err := filepath.Abs(values.StackDir)
			if err != nil || (dir != root && !strings.HasPrefix(dir, root+string(filepath.Separator))) {
				return nil, &fsguard.ForbiddenPathError{}
			}
			spec := docker.ComposeSpec{
				StackName: values.StackName, StackDir: dir,
				ComposeFile: filepath.Join(dir, filepath.Base(values.ComposeFile)),
			}
			if values.EnvFile != "" {
				spec.EnvFile = filepath.Join(dir, filepath.Base(values.EnvFile))
			}
			timeout := time.Duration(values.TimeoutMs) * time.Millisecond
			result := docker.NewComposeRunner("").Run(ctx.Ctx, spec, values.Args, timeout)
			answer := map[string]any{
				"ok": result.OK, "output": result.Output, "timedOut": result.TimedOut,
				"error": result.Error,
			}
			if result.ExitCode != nil {
				answer["exitCode"] = *result.ExitCode
			}
			return answer, nil
		},
		"net.ports": func(params json.RawMessage, ctx *rpc.Context) (any, error) {
			used := r.ports()
			out := make([]map[string]any, 0, len(used))
			for _, entry := range used {
				out = append(out, map[string]any{"port": entry.Port, "proto": entry.Proto, "appId": nil})
			}
			return map[string]any{"used": out, "free": []any{}}, nil
		},
	}
}

func (r *Runtime) appAction(ctx *rpc.Context, params json.RawMessage, run func(id string, values idParams) error, state string) (any, error) {
	values, err := decodeParams[idParams](params)
	if err != nil {
		return nil, err
	}
	if err := requiredString(values.ID, "An app id"); err != nil {
		return nil, err
	}
	if err := run(values.ID, values); err != nil {
		return nil, err
	}
	return map[string]any{"state": state}, nil
}

// pushLoop runs a repeating push until the request is cancelled. A hub that
// walks away must not leave a collector running for good.
func pushLoop(ctx context.Context, interval time.Duration, run func() (any, error), push func(any)) {
	if interval < 250*time.Millisecond {
		interval = 250 * time.Millisecond
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			value, err := run()
			if err == nil {
				push(value)
			}
			// The next tick tries again; the hub notices missing samples.
		}
	}
}

func (r *Runtime) appsLogs(ctx *rpc.Context, params json.RawMessage) (any, error) {
	values, err := decodeParams[idParams](params)
	if err != nil {
		return nil, err
	}
	if err := requiredString(values.ID, "An app id"); err != nil {
		return nil, err
	}
	tail := values.Tail
	follow := values.Follow == nil || *values.Follow
	var follower docker.LogFollower
	channel := ctx.Channels.Open(rpc.ChannelHandlers{
		OnClose: func() {
			if follower != nil {
				follower.Stop()
				follower = nil
			}
		},
	})
	channel.SendReady("log", false)
	stop := func() {
		if follower != nil {
			follower.Stop()
			follower = nil
		}
	}
	if !follow {
		go func() {
			lines, err := r.docker.Logs(ctx.Ctx, values.ID, docker.LogOptions{Tail: &tail})
			if err != nil {
				channel.SendError("DOCKER_UNREACHABLE", err.Error())
				channel.Close(1011, "upstream")
				return
			}
			for _, line := range lines {
				channel.SendLine(line.Stream, line.Text)
			}
			channel.Close(0, "log-ended")
		}()
		return map[string]any{"channel": channel.ID}, nil
	}
	go func() {
		opened, err := r.docker.FollowLogs(ctx.Ctx, values.ID, docker.LogOptions{Tail: &tail}, docker.FollowHandlers{
			OnLine: func(line wire.AppLogLine) { channel.SendLine(line.Stream, line.Text) },
			OnEnd: func() {
				stop()
				channel.Close(0, "log-ended")
			},
			OnError: func(err error) {
				stop()
				channel.SendError("DOCKER_UNREACHABLE", err.Error())
				channel.Close(1011, "upstream")
			},
		})
		if err != nil {
			channel.SendError("DOCKER_UNREACHABLE", err.Error())
			channel.Close(1011, "upstream")
			return
		}
		if !channel.IsOpen() {
			opened.Stop()
			return
		}
		follower = opened
	}()
	return map[string]any{"channel": channel.ID}, nil
}

func (r *Runtime) openTerminal(ctx *rpc.Context, params json.RawMessage, mode docker.TerminalMode) (any, error) {
	values, err := decodeParams[idParams](params)
	if err != nil {
		return nil, err
	}
	if err := requiredString(values.ID, "An app id"); err != nil {
		return nil, err
	}
	var (
		session docker.TerminalSession
		mu      sync.Mutex
		closed  bool
	)
	closeAll := func() {
		mu.Lock()
		defer mu.Unlock()
		if closed {
			return
		}
		closed = true
		session.Close()
	}
	channel := ctx.Channels.Open(rpc.ChannelHandlers{
		OnInput: func(data []byte) {
			mu.Lock()
			ok := !closed
			current := session
			mu.Unlock()
			if ok {
				current.Write(string(data))
			}
		},
		OnResize: func(cols, rows int) {
			mu.Lock()
			ok := !closed
			current := session
			mu.Unlock()
			if ok {
				_ = current.Resize(cols, rows)
			}
		},
		OnClose: closeAll,
	})
	go func() { <-ctx.Ctx.Done(); channel.Close(0, "cancelled") }()
	channel.SendReady("stdin", true)
	opened, err := r.docker.OpenTerminal(ctx.Ctx, values.ID, mode, docker.TerminalHandlers{
		OnData: func(_ byte, data []byte) { channel.SendData(data) },
		OnEnd: func(code int, reason string) {
			channel.Close(code, reason)
			closeAll()
		},
		OnError: func(error) {
			channel.SendError("TERMINAL_UNAVAILABLE", "The terminal stopped answering.")
			channel.Close(1011, "upstream")
			closeAll()
		},
	})
	if err != nil {
		// The channel was opened before Docker answered; without this a failed
		// open leaves it counting against the hub's open channels.
		channel.Close(1011, "terminal unavailable")
		closeAll()
		return nil, rpc.Fail(rpc.UpstreamFailure, err.Error())
	}
	mu.Lock()
	session = opened
	wasClosed := closed
	mu.Unlock()
	if wasClosed {
		opened.Close()
	}
	return map[string]any{"channel": channel.ID}, nil
}

func (r *Runtime) download(ctx *rpc.Context, params json.RawMessage) (any, error) {
	values, err := decodeParams[fileParams](params)
	if err != nil {
		return nil, err
	}
	scope, err := r.openScope(values.Scope)
	if err != nil {
		return nil, fileFailure(err)
	}
	reader, size, err := files.Download(scope, values.rel())
	if err != nil {
		scope.Close()
		return nil, fileFailure(err)
	}
	channel := ctx.Channels.Open(rpc.ChannelHandlers{OnClose: func() { reader.Close() }})
	channel.SendReady("log", false)
	go func() {
		defer scope.Close()
		defer reader.Close()
		buf := make([]byte, 32*1024)
		for {
			n, readErr := reader.Read(buf)
			if n > 0 {
				channel.SendData(append([]byte(nil), buf[:n]...))
			}
			if readErr != nil {
				if readErr == io.EOF {
					channel.Close(0, "download-ended")
				} else {
					channel.SendError("DOWNLOAD_FAILED", readErr.Error())
					channel.Close(1011, "upstream")
				}
				return
			}
		}
	}()
	return map[string]any{"channel": channel.ID, "size": size}, nil
}

func (r *Runtime) upload(ctx *rpc.Context, params json.RawMessage) (any, error) {
	values, err := decodeParams[struct {
		Scope    ScopeParam `json:"scope"`
		Path     *string    `json:"path"`
		Size     int64      `json:"size"`
		MaxBytes int64      `json:"maxBytes"`
	}](params)
	if err != nil {
		return nil, err
	}
	scope, err := r.openScope(values.Scope)
	if err != nil {
		return nil, fileFailure(err)
	}
	rel := ""
	if values.Path != nil {
		rel = *values.Path
	}
	reader, writer := io.Pipe()
	var (
		mu       sync.Mutex
		received int64
		closed   bool
	)
	channel := ctx.Channels.Open(rpc.ChannelHandlers{
		OnInput: func(data []byte) {
			mu.Lock()
			done := closed
			if !done {
				received += int64(len(data))
			}
			mu.Unlock()
			if done {
				return
			}
			_, _ = writer.Write(data)
		},
		OnEnd: func() {
			mu.Lock()
			done, count := closed, received
			closed = true
			mu.Unlock()
			if done {
				return
			}
			// A short file is an interrupted upload, not a smaller one: the
			// temporary file is thrown away and the old file stays.
			if values.Size >= 0 && count != values.Size {
				_ = writer.CloseWithError(errors.New("The upload stopped before the whole file arrived."))
				return
			}
			_ = writer.Close()
		},
		OnClose: func() {
			mu.Lock()
			done := closed
			closed = true
			mu.Unlock()
			if !done {
				// Aborted by the hub: never rename a partial file over the old one.
				_ = writer.CloseWithError(errors.New("The upload was cancelled."))
			}
		},
	})
	go func() { <-ctx.Ctx.Done(); channel.Close(0, "cancelled") }()
	channel.SendReady("stdin", false)
	go func() {
		defer scope.Close()
		maxBytes := values.MaxBytes
		if maxBytes <= 0 {
			maxBytes = files.MaxUploadBytes
		}
		written, uploadErr := files.Upload(scope, rel, reader, maxBytes)
		if uploadErr != nil {
			channel.SendError("UPLOAD_FAILED", uploadErr.Error())
			channel.Close(1011, "upstream")
			return
		}
		channel.SendInfo("uploaded " + itoa64(written) + " bytes")
		channel.Close(0, "upload-ended")
	}()
	return map[string]any{"channel": channel.ID}, nil
}

func itoa64(value int64) string {
	if value == 0 {
		return "0"
	}
	digits := ""
	for value > 0 {
		digits = string(rune('0'+value%10)) + digits
		value /= 10
	}
	return digits
}

func (r *Runtime) settingsFile(params fileParams) (wire.FileContent, error) {
	scope, err := r.openScope(params.Scope)
	if err != nil {
		return wire.FileContent{}, err
	}
	defer scope.Close()
	file, err := files.Read(scope, params.rel(), 0)
	if err != nil {
		return wire.FileContent{}, err
	}
	if file.Binary {
		return file, rpc.Fail(rpc.InvalidParams,
			"That file is not a text file, so its settings cannot be edited here.")
	}
	if file.Truncated {
		return file, rpc.Fail(rpc.UpstreamFailure, "That file is too large to edit as settings.")
	}
	return file, nil
}

func (r *Runtime) configRead(params json.RawMessage) (any, error) {
	return fileOp(func() (any, error) {
		values, err := decodeParams[fileParams](params)
		if err != nil {
			return nil, err
		}
		file, err := r.settingsFile(values)
		if err != nil {
			return nil, err
		}
		if values.Format == "" || values.Format == "properties" {
			document := games.ParseProperties(file.Content)
			return map[string]any{"raw": file.Content, "document": document, "truncated": false}, nil
		}
		return map[string]any{"raw": file.Content, "document": nil, "truncated": false}, nil
	})
}

func (r *Runtime) configWrite(ctx context.Context, params json.RawMessage) (any, error) {
	return fileOp(func() (any, error) {
		values, err := decodeParams[struct {
			Scope      ScopeParam        `json:"scope"`
			Path       *string           `json:"path"`
			Format     string            `json:"format"`
			Values     map[string]string `json:"values"`
			DataTarget string            `json:"dataTarget"`
		}](params)
		if err != nil {
			return nil, err
		}
		if values.Format != "" && values.Format != "properties" {
			return nil, rpc.Fail(rpc.InvalidParams,
				"Only properties files can be updated, one text value per setting.")
		}
		if len(values.Values) == 0 {
			return nil, rpc.Fail(rpc.InvalidParams,
				"Only properties files can be updated, one text value per setting.")
		}
		rel := ""
		if values.Path != nil {
			rel = *values.Path
		}
		file, err := r.settingsFile(fileParams{Scope: values.Scope, Path: &rel})
		if err != nil {
			return nil, err
		}
		next, err := games.UpdateProperties(games.ParseProperties(file.Content), values.Values)
		if err != nil {
			return nil, rpc.Fail(rpc.InvalidParams, err.Error())
		}
		scope, err := r.openScope(values.Scope)
		if err != nil {
			return nil, err
		}
		defer scope.Close()

		serialized := games.SerializeProperties(next)
		// A game image owns its data folder and its files. Writing those with a
		// rename would hand them to the Sett user and lock the game out, so when
		// the file belongs to another user the content goes in through the
		// game's own container, which keeps the owner.
		if name, err := scope.Rel(rel); err == nil && values.DataTarget != "" && os.Getuid() != 0 {
			if info, statErr := scope.OS().Lstat(name); statErr == nil &&
				info.Mode().IsRegular() && fileOwner(info) != uint32(os.Getuid()) {
				if containerID, containerErr := r.gameContainer(ctx, values.Scope); containerErr == nil {
					owner := containerOwner(info)
					if err := r.writeThroughContainer(ctx, containerID, owner, rel, serialized, values.DataTarget); err != nil {
						return nil, err
					}
					return map[string]any{"ok": true}, nil
				}
			}
		}
		if _, err := files.Write(scope, rel, serialized, true); err != nil {
			return nil, err
		}
		return map[string]any{"ok": true}, nil
	})
}

// fileOwner is the uid that owns a file, whatever the platform.
func fileOwner(info fs.FileInfo) uint32 {
	if stat, ok := info.Sys().(*syscall.Stat_t); ok {
		return stat.Uid
	}
	return uint32(os.Getuid())
}

// gameContainer finds the running container of a game's stack: the one that
// owns the data folder's files.
func (r *Runtime) gameContainer(ctx context.Context, scope ScopeParam) (string, error) {
	name := scope.StackName
	if scope.Kind == "game" {
		if known, ok := r.stackForGame(scope.GameID); ok {
			name = known
		}
	}
	if name == "" {
		return "", errors.New("no stack for this game")
	}
	containers, err := r.docker.List(ctx)
	if err != nil {
		return "", err
	}
	for _, container := range containers {
		if container.Labels["com.docker.compose.project"] != name {
			continue
		}
		if container.State != wire.AppStateRunning {
			continue
		}
		return container.ID, nil
	}
	return "", errors.New("the game container is not running")
}

// containerOwner is the uid:gid a write should run as, or "" when the
// platform does not say.
func containerOwner(info fs.FileInfo) string {
	if stat, ok := info.Sys().(*syscall.Stat_t); ok {
		return fmt.Sprintf("%d:%d", stat.Uid, stat.Gid)
	}
	return ""
}

// writeThroughContainer writes one file as its owner inside the container,
// keeping that owner and leaving a .bak.1 behind. The path is a positional
// argument, never part of the shell text.
func (r *Runtime) writeThroughContainer(ctx context.Context, containerID, user, rel, content, dataTarget string) error {
	target := strings.TrimSuffix(dataTarget, "/") + "/" + rel
	argv := []string{
		"sh", "-c", `cp -p "$1" "$1.bak.1" 2>/dev/null || true; cat > "$1"`, "sh", target,
	}
	if _, err := r.docker.ExecInput(ctx, containerID, user, argv, strings.NewReader(content)); err != nil {
		return rpc.Fail(rpc.UpstreamFailure, "The settings could not be written into the server.")
	}
	return nil
}

func (r *Runtime) restoreBackup(params json.RawMessage) (any, error) {
	values, err := decodeParams[struct {
		GameID     string `json:"gameId"`
		BackupPath string `json:"backupPath"`
	}](params)
	if err != nil {
		return nil, err
	}
	if err := requiredString(values.GameID, "gameId"); err != nil {
		return nil, err
	}
	if err := requiredString(values.BackupPath, "backupPath"); err != nil {
		return nil, err
	}
	target, err := r.scopeRoot(ScopeParam{Kind: "game", GameID: values.GameID})
	if err != nil {
		return nil, err
	}
	allowed, err := games.BackupDir(r.dataDir, values.GameID)
	if err != nil {
		return nil, err
	}
	realAllowed, err := filepath.EvalSymlinks(allowed)
	if err != nil {
		realAllowed = allowed
	}
	realArchive, err := filepath.EvalSymlinks(values.BackupPath)
	if err != nil {
		return nil, rpc.Fail(rpc.NotFound, "That backup file is not there.")
	}
	if realArchive != realAllowed && !strings.HasPrefix(realArchive, realAllowed+string(filepath.Separator)) {
		return nil, rpc.Fail(rpc.Forbidden, "That file is not one of this game's backups.")
	}
	previous, err := games.RestoreBackup(realArchive, target, nil, nil)
	if err != nil {
		return nil, err
	}
	var previousValue any
	if previous != nil {
		previousValue = *previous
	}
	return map[string]any{"previousDataPath": previousValue}, nil
}
