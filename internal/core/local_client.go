package core

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"strconv"
	"sync"
	"time"

	"github.com/srrma/sett/internal/agent"
	"github.com/srrma/sett/internal/agent/collect"
	"github.com/srrma/sett/internal/agent/docker"
	"github.com/srrma/sett/internal/agent/games"
	"github.com/srrma/sett/internal/agent/rpc"
	"github.com/srrma/sett/internal/wire"
)

// LocalClient is the machine Sett runs on. No socket, no loopback
// round-trip: the agent module is called directly, which keeps the local host
// out of the "localhost does not resolve in a container" class of bugs.
//
// The collector keeps the previous counter readings, so two collections must
// never run at once: one at a time, in the order they were asked for.
type LocalClient struct {
	collector collect.Collector
	docker    *docker.Client
	runtime   *agent.Runtime
	ports     func() []wire.PortUse

	collectMu sync.Mutex
}

func NewLocalClient(collector collect.Collector, dockerClient *docker.Client, runtime *agent.Runtime, ports func() []wire.PortUse) *LocalClient {
	return &LocalClient{collector: collector, docker: dockerClient, runtime: runtime, ports: ports}
}

func (c *LocalClient) HostInfo(ctx context.Context) (wire.HostInfo, error) {
	c.collectMu.Lock()
	defer c.collectMu.Unlock()
	// Through the runtime, not the collector: the runtime fills the Docker and
	// Compose versions that onboarding checks, and caches them per process.
	return c.runtime.Metadata(ctx)
}

func (c *LocalClient) StatsOnce(ctx context.Context) (wire.MetricSample, error) {
	c.collectMu.Lock()
	defer c.collectMu.Unlock()
	return c.collector.Collect(ctx)
}

func (c *LocalClient) Ping(ctx context.Context) (bool, string) { return true, "" }
func (c *LocalClient) DockerPing(ctx context.Context) (bool, string) {
	return c.docker.Ping(ctx)
}

func (c *LocalClient) ListApps(ctx context.Context) ([]docker.ContainerSummary, error) {
	return c.docker.List(ctx)
}

func (c *LocalClient) InspectApp(ctx context.Context, id string) (docker.ContainerDetail, error) {
	return c.docker.Inspect(ctx, id)
}

func (c *LocalClient) StartApp(ctx context.Context, id string) error { return c.docker.Start(ctx, id) }
func (c *LocalClient) StopApp(ctx context.Context, id string, timeoutSeconds int) error {
	return c.docker.Stop(ctx, id, timeoutSeconds)
}
func (c *LocalClient) RestartApp(ctx context.Context, id string, timeoutSeconds int) error {
	return c.docker.Restart(ctx, id, timeoutSeconds)
}
func (c *LocalClient) PauseApp(ctx context.Context, id string) error { return c.docker.Pause(ctx, id) }
func (c *LocalClient) UnpauseApp(ctx context.Context, id string) error {
	return c.docker.Unpause(ctx, id)
}
func (c *LocalClient) RemoveApp(ctx context.Context, id string, force bool) error {
	return c.docker.Remove(ctx, id, force)
}

func (c *LocalClient) AppLogs(ctx context.Context, id string, tail int) ([]wire.AppLogLine, error) {
	return c.docker.Logs(ctx, id, docker.LogOptions{Tail: &tail})
}

func (c *LocalClient) FollowAppLogs(ctx context.Context, id string, tail int, handlers docker.FollowHandlers) (docker.LogFollower, error) {
	return c.docker.FollowLogs(ctx, id, docker.LogOptions{Tail: &tail}, handlers)
}

// AppStats has its own per-container counters, so it must not queue behind (or
// block) the host metrics collector.
func (c *LocalClient) AppStats(ctx context.Context, id string) (docker.ContainerStat, error) {
	return c.docker.StatsOnce(ctx, id)
}

func (c *LocalClient) OpenTerminalApp(ctx context.Context, id string, mode docker.TerminalMode, handlers docker.TerminalHandlers) (docker.TerminalSession, error) {
	return c.docker.OpenTerminal(ctx, id, mode, handlers)
}

func (c *LocalClient) ListeningPorts(ctx context.Context) ([]wire.PortUse, error) {
	if c.ports == nil {
		return nil, nil
	}
	return c.ports(), nil
}

func (c *LocalClient) SendConsoleInput(ctx context.Context, id, data string) error {
	session, err := c.docker.OpenTerminal(ctx, id, docker.TerminalAttach, docker.TerminalHandlers{
		OnData: func(byte, []byte) {}, OnEnd: func(int, string) {}, OnError: func(error) {},
	})
	if err != nil {
		return err
	}
	defer session.Close()
	session.Write(data)
	return nil
}

func (c *LocalClient) GameRcon(ctx context.Context, gameID, command string, target games.RconTarget) (string, error) {
	result, err := rpcAs[struct {
		Output string `json:"output"`
	}](c, ctx, "game.rcon", map[string]any{"command": command, "target": target})
	if err != nil {
		return "", err
	}
	return result.Output, nil
}

func (c *LocalClient) TagImage(ctx context.Context, source, target string) error {
	_, err := c.rpc(ctx, "images.tag", map[string]any{"source": source, "target": target})
	return err
}

func (c *LocalClient) ImageDigest(ctx context.Context, image string) (*string, error) {
	result, err := rpcAs[struct {
		Digest *string `json:"digest"`
	}](c, ctx, "images.digest", map[string]any{"image": image})
	if err != nil {
		return nil, err
	}
	return result.Digest, nil
}

func (c *LocalClient) FsList(ctx context.Context, scope ScopeParam, path string) (wire.FileList, error) {
	return rpcAs[wire.FileList](c, ctx, "fs.list", map[string]any{"scope": scope, "path": path})
}

func (c *LocalClient) FsRead(ctx context.Context, scope ScopeParam, path string) (wire.FileContent, error) {
	return rpcAs[wire.FileContent](c, ctx, "fs.read", map[string]any{"scope": scope, "path": path})
}

func (c *LocalClient) FsWrite(ctx context.Context, scope ScopeParam, path, content string, createBackup bool) (*string, error) {
	result, err := rpcAs[struct {
		BackupPath *string `json:"backupPath"`
	}](c, ctx, "fs.write", map[string]any{"scope": scope, "path": path, "content": content, "createBackup": createBackup})
	if err != nil {
		return nil, err
	}
	return result.BackupPath, nil
}

func (c *LocalClient) FsMkdir(ctx context.Context, scope ScopeParam, path string) error {
	_, err := c.rpc(ctx, "fs.mkdir", map[string]any{"scope": scope, "path": path})
	return err
}

func (c *LocalClient) FsRename(ctx context.Context, scope ScopeParam, from, to string) error {
	_, err := c.rpc(ctx, "fs.rename", map[string]any{"scope": scope, "path": from, "to": to})
	return err
}

func (c *LocalClient) FsDelete(ctx context.Context, scope ScopeParam, path string) error {
	_, err := c.rpc(ctx, "fs.delete", map[string]any{"scope": scope, "path": path})
	return err
}

func (c *LocalClient) FsZip(ctx context.Context, scope ScopeParam, path, to string) error {
	_, err := c.rpc(ctx, "fs.zip", map[string]any{"scope": scope, "path": path, "to": to})
	return err
}

func (c *LocalClient) FsUnzip(ctx context.Context, scope ScopeParam, path, to string) error {
	_, err := c.rpc(ctx, "fs.unzip", map[string]any{"scope": scope, "path": path, "to": to})
	return err
}

func (c *LocalClient) GameConfigRead(ctx context.Context, scope ScopeParam, path, format string) (GameConfigRead, error) {
	return rpcAs[GameConfigRead](c, ctx, "game.config.read", map[string]any{"scope": scope, "path": path, "format": format})
}

func (c *LocalClient) GameConfigWrite(ctx context.Context, scope ScopeParam, path, format string, values map[string]string, dataTarget string) error {
	_, err := c.rpc(ctx, "game.config.write", map[string]any{"scope": scope, "path": path, "format": format, "values": values, "dataTarget": dataTarget})
	return err
}

func (c *LocalClient) BackupCreate(ctx context.Context, gameID string) (string, int64, error) {
	result, err := rpcAs[struct {
		Path  string `json:"path"`
		Bytes int64  `json:"bytes"`
	}](c, ctx, "backup.create", map[string]any{"gameId": gameID})
	return result.Path, result.Bytes, err
}

func (c *LocalClient) BackupDelete(ctx context.Context, gameID, backupPath string) error {
	_, err := c.rpc(ctx, "backup.delete", map[string]any{"gameId": gameID, "backupPath": backupPath})
	return err
}

func (c *LocalClient) BackupPrune(ctx context.Context, gameID string, keep int) ([]string, error) {
	result, err := rpcAs[struct {
		Removed []string `json:"removed"`
	}](c, ctx, "backup.prune", map[string]any{"gameId": gameID, "keep": keep})
	return result.Removed, err
}

func (c *LocalClient) BackupRestore(ctx context.Context, gameID, backupPath string) (*string, error) {
	result, err := rpcAs[struct {
		PreviousDataPath *string `json:"previousDataPath"`
	}](c, ctx, "backup.restore", map[string]any{"gameId": gameID, "backupPath": backupPath})
	return result.PreviousDataPath, err
}

// FsUpload runs the agent's upload handler with a local channel in place of a
// socket, so the streaming path is the same one a remote host uses.
func (c *LocalClient) FsUpload(ctx context.Context, scope ScopeParam, path string, body io.Reader, size int64) error {
	var (
		mu      sync.Mutex
		failure error
		settle  chan error
	)
	settle = make(chan error, 1)
	mux := rpc.NewMux(func([]byte) {}, func(frame wire.AgentChannelServerFrame) {
		mu.Lock()
		if frame.T == "error" {
			failure = errors.New(frame.Message)
		}
		mu.Unlock()
		if frame.T == "exit" {
			code, _ := frame.Code.(int)
			mu.Lock()
			deferred := failure
			mu.Unlock()
			if code == 0 {
				settle <- nil
			} else if deferred != nil {
				settle <- deferred
			} else {
				settle <- errors.New("The upload did not finish.")
			}
		}
	}, nil, 0, nil)
	handler := c.runtime.Handlers()["fs.upload"]
	if handler == nil {
		return errors.New("The local agent has no fs.upload.")
	}
	raw, _ := json.Marshal(map[string]any{"scope": scope, "path": path, "size": size})
	opened, err := handler(raw, &rpc.Context{Ctx: ctx, Channels: mux, Notify: func(string, any) {}})
	if err != nil {
		return err
	}
	channelID := uint32(opened.(map[string]any)["channel"].(uint32))
	go func() {
		buf := make([]byte, 32*1024)
		for {
			n, readErr := body.Read(buf)
			if n > 0 {
				mux.HandleBinary(wire.EncodeStreamFrame(channelID, buf[:n]))
			}
			if readErr != nil {
				if readErr == io.EOF {
					mux.HandleControl([]byte(`{"t":"end","channel":` + strconv.FormatInt(int64(channelID), 10) + `}`))
				} else {
					mux.HandleControl([]byte(`{"t":"close","channel":` + strconv.FormatInt(int64(channelID), 10) + `}`))
				}
				return
			}
		}
	}()
	select {
	case err := <-settle:
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (c *LocalClient) FsDownload(ctx context.Context, scope ScopeParam, path string, handlers DownloadHandlers) (func(), error) {
	mux := rpc.NewMux(func(frame []byte) {
		_, data, err := wire.DecodeStreamFrame(frame)
		if err == nil {
			handlers.OnData(data)
		}
	}, func(frame wire.AgentChannelServerFrame) {
		switch frame.T {
		case "error":
			handlers.OnError(errors.New(frame.Message))
		case "exit":
			code, _ := frame.Code.(int)
			if code == 0 {
				handlers.OnEnd()
			} else {
				handlers.OnError(errors.New(frame.Reason))
			}
		}
	}, nil, 0, nil)
	handler := c.runtime.Handlers()["fs.download"]
	if handler == nil {
		return nil, errors.New("The local agent has no fs.download.")
	}
	raw, _ := json.Marshal(map[string]any{"scope": scope, "path": path})
	opened, err := handler(raw, &rpc.Context{Ctx: ctx, Channels: mux, Notify: func(string, any) {}})
	if err != nil {
		return nil, err
	}
	channelID := uint32(opened.(map[string]any)["channel"].(uint32))
	var once sync.Once
	stop := func() {
		once.Do(func() {
			mux.HandleControl([]byte(`{"t":"close","channel":` + strconv.FormatInt(int64(channelID), 10) + `}`))
		})
	}
	return stop, nil
}

func (c *LocalClient) ComposeRun(ctx context.Context, stackName, stackDir, composeFile, envFile string, args []string, timeout time.Duration) (docker.ComposeResult, error) {
	spec := docker.ComposeSpec{
		StackName: stackName, StackDir: stackDir, ComposeFile: composeFile, EnvFile: envFile,
	}
	return docker.NewComposeRunner("").Run(ctx, spec, args, timeout), nil
}

func (c *LocalClient) rpc(ctx context.Context, method string, params any) (any, error) {
	handler := c.runtime.Handlers()[method]
	if handler == nil {
		return nil, errors.New("The local agent has no " + method + ".")
	}
	mux := rpc.NewMux(nil, nil, nil, 0, nil)
	raw, err := json.Marshal(params)
	if err != nil {
		return nil, err
	}
	return handler(raw, &rpc.Context{Ctx: ctx, Channels: mux, Notify: func(string, any) {}})
}

func rpcAs[T any](c *LocalClient, ctx context.Context, method string, params any) (T, error) {
	var value T
	result, err := c.rpc(ctx, method, params)
	if err != nil {
		return value, err
	}
	encoded, err := json.Marshal(result)
	if err != nil {
		return value, err
	}
	err = json.Unmarshal(encoded, &value)
	return value, err
}
