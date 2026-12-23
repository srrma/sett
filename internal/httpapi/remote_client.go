package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"sync"
	"time"

	"github.com/srrma/sett/internal/agent/docker"
	"github.com/srrma/sett/internal/agent/games"
	"github.com/srrma/sett/internal/agent/rpc"
	"github.com/srrma/sett/internal/core"
	"github.com/srrma/sett/internal/wire"
)

// The most text a remote read asks for, so the reply stays under the message
// limit.
const remoteReadBytes = 128 * 1024

// RemoteClient is one host's agent over the agent link. It implements the same
// interface as the local client, so feature code never asks which one it has.
type RemoteClient struct {
	conn *rpcConn
}

func NewRemoteClient(conn *rpcConn) *RemoteClient { return &RemoteClient{conn: conn} }

func remoteFailure(err error) error {
	var remote *rpcRemoteError
	if errors.As(err, &remote) {
		return &rpc.Failure{Code: remote.Code, Message: remote.Message, Data: remote.Data}
	}
	return err
}

func callAs[T any](c *RemoteClient, ctx context.Context, method string, params any, timeout time.Duration) (T, error) {
	var value T
	raw, err := c.conn.call(ctx, method, params, timeout, false)
	if err != nil {
		return value, remoteFailure(err)
	}
	if len(raw) == 0 || string(raw) == "null" {
		return value, nil
	}
	if err := json.Unmarshal(raw, &value); err != nil {
		return value, err
	}
	return value, nil
}

func (c *RemoteClient) HostInfo(ctx context.Context) (wire.HostInfo, error) {
	return callAs[wire.HostInfo](c, ctx, "host.info", nil, 0)
}

func (c *RemoteClient) StatsOnce(ctx context.Context) (wire.MetricSample, error) {
	return callAs[wire.MetricSample](c, ctx, "host.statsOnce", nil, 0)
}

func (c *RemoteClient) Ping(ctx context.Context) (bool, string) {
	if !c.conn.isOpen() {
		return false, "not connected"
	}
	if _, err := c.conn.call(ctx, "host.info", nil, 5*time.Second, false); err != nil {
		return false, err.Error()
	}
	return true, ""
}

func (c *RemoteClient) DockerPing(ctx context.Context) (bool, string) {
	if !c.conn.isOpen() {
		return false, "not connected"
	}
	result, err := callAs[struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
	}](c, ctx, "docker.ping", nil, 5*time.Second)
	if err != nil {
		return false, err.Error()
	}
	return result.OK, result.Error
}

func (c *RemoteClient) ListApps(ctx context.Context) ([]docker.ContainerSummary, error) {
	return callAs[[]docker.ContainerSummary](c, ctx, "apps.list", map[string]any{"all": true}, 0)
}

func (c *RemoteClient) InspectApp(ctx context.Context, id string) (docker.ContainerDetail, error) {
	return callAs[docker.ContainerDetail](c, ctx, "apps.inspect", map[string]any{"id": id}, 0)
}

func (c *RemoteClient) StartApp(ctx context.Context, id string) error {
	_, err := c.conn.call(ctx, "apps.start", map[string]any{"id": id}, 0, false)
	return remoteFailure(err)
}

func (c *RemoteClient) StopApp(ctx context.Context, id string, timeoutSeconds int) error {
	_, err := c.conn.call(ctx, "apps.stop", map[string]any{"id": id, "timeoutSeconds": timeoutSeconds}, 0, false)
	return remoteFailure(err)
}

func (c *RemoteClient) RestartApp(ctx context.Context, id string, timeoutSeconds int) error {
	_, err := c.conn.call(ctx, "apps.restart", map[string]any{"id": id, "timeoutSeconds": timeoutSeconds}, 0, false)
	return remoteFailure(err)
}

func (c *RemoteClient) PauseApp(ctx context.Context, id string) error {
	_, err := c.conn.call(ctx, "apps.pause", map[string]any{"id": id}, 0, false)
	return remoteFailure(err)
}

func (c *RemoteClient) UnpauseApp(ctx context.Context, id string) error {
	_, err := c.conn.call(ctx, "apps.unpause", map[string]any{"id": id}, 0, false)
	return remoteFailure(err)
}

func (c *RemoteClient) RemoveApp(ctx context.Context, id string, force bool) error {
	_, err := c.conn.call(ctx, "apps.remove", map[string]any{"id": id, "force": force}, 0, false)
	return remoteFailure(err)
}

func (c *RemoteClient) AppLogs(ctx context.Context, id string, tail int) ([]wire.AppLogLine, error) {
	lines := []wire.AppLogLine{}
	done := make(chan error, 1)
	var once sync.Once
	finish := func(err error) { once.Do(func() { done <- err }) }
	channel, err := c.conn.openChannel(ctx, "apps.logs",
		map[string]any{"id": id, "tail": tail, "follow": false},
		remoteChannelHandlers{
			OnFrame: func(frame wire.AgentChannelServerFrame) {
				switch frame.T {
				case "line":
					lines = append(lines, wire.AppLogLine{Stream: frame.Stream, Text: frame.Text})
				case "error":
					code, _ := frame.Code.(string)
					finish(&rpc.Failure{Code: wire.RPCUpstreamFailure, Message: frame.Message})
					_ = code
				case "exit":
					finish(nil)
				}
			},
			OnClose: func(code int, reason string) {
				if code == 0 {
					finish(nil)
				} else {
					finish(errors.New(reason))
				}
			},
		})
	if err != nil {
		return nil, err
	}
	defer channel.close()
	select {
	case err := <-done:
		return lines, err
	case <-ctx.Done():
		return lines, ctx.Err()
	case <-time.After(60 * time.Second):
		return lines, errors.New("The machine took too long to answer.")
	}
}

func (c *RemoteClient) FollowAppLogs(ctx context.Context, id string, tail int, handlers docker.FollowHandlers) (docker.LogFollower, error) {
	var once sync.Once
	end := func(err error) {
		once.Do(func() {
			if err != nil {
				handlers.OnError(err)
			} else {
				handlers.OnEnd()
			}
		})
	}
	channel, err := c.conn.openChannel(ctx, "apps.logs",
		map[string]any{"id": id, "tail": tail, "follow": true},
		remoteChannelHandlers{
			OnFrame: func(frame wire.AgentChannelServerFrame) {
				switch frame.T {
				case "line":
					handlers.OnLine(wire.AppLogLine{Stream: frame.Stream, Text: frame.Text})
				case "error":
					end(errors.New(frame.Message))
				case "exit":
					end(nil)
				}
			},
			OnClose: func(code int, reason string) {
				if code == 0 {
					end(nil)
				} else {
					end(errors.New(reason))
				}
			},
		})
	if err != nil {
		return nil, err
	}
	return &remoteFollower{channel: channel, once: &once}, nil
}

type remoteFollower struct {
	channel *remoteChannel
	once    *sync.Once
}

func (f *remoteFollower) Stop() {
	f.once.Do(func() {})
	f.channel.close()
}

func (c *RemoteClient) AppStats(ctx context.Context, id string) (docker.ContainerStat, error) {
	return callAs[docker.ContainerStat](c, ctx, "apps.stats", map[string]any{"id": id, "once": true}, 0)
}

func (c *RemoteClient) OpenTerminalApp(ctx context.Context, id string, mode docker.TerminalMode, handlers docker.TerminalHandlers) (docker.TerminalSession, error) {
	method := "apps.exec"
	params := map[string]any{"id": id, "tty": true}
	if mode == docker.TerminalAttach {
		method = "apps.attach"
		params = map[string]any{"id": id, "mode": "stdin"}
	}
	var once sync.Once
	finish := func(code int, reason string) { once.Do(func() { handlers.OnEnd(code, reason) }) }
	channel, err := c.conn.openChannel(ctx, method, params, remoteChannelHandlers{
		OnData: func(data []byte) { handlers.OnData(1, data) },
		OnFrame: func(frame wire.AgentChannelServerFrame) {
			switch frame.T {
			case "error":
				handlers.OnError(errors.New(frame.Message))
			case "exit":
				code := 0
				if value, ok := frame.Code.(float64); ok {
					code = int(value)
				}
				finish(code, frame.Reason)
			}
		},
		OnClose: func(code int, reason string) { finish(code, reason) },
	})
	if err != nil {
		return docker.TerminalSession{}, err
	}
	session := docker.TerminalSession{
		Mode: mode, TTY: true, CanResize: mode == docker.TerminalExec,
		Write: func(data string) { channel.sendInput([]byte(data)) },
		Resize: func(cols, rows int) error {
			if mode != docker.TerminalExec {
				return nil
			}
			channel.resize(cols, rows)
			return nil
		},
		Close: func() { channel.close() },
	}
	return session, nil
}

func (c *RemoteClient) ListeningPorts(ctx context.Context) ([]wire.PortUse, error) {
	result, err := callAs[struct {
		Used []struct {
			Port  int    `json:"port"`
			Proto string `json:"proto"`
		} `json:"used"`
	}](c, ctx, "net.ports", nil, 0)
	if err != nil {
		return nil, err
	}
	ports := make([]wire.PortUse, 0, len(result.Used))
	for _, entry := range result.Used {
		if entry.Proto == "tcp" || entry.Proto == "udp" {
			ports = append(ports, wire.PortUse{Port: entry.Port, Proto: entry.Proto})
		}
	}
	sortPorts(ports)
	return ports, nil
}

func sortPorts(ports []wire.PortUse) {
	for i := 1; i < len(ports); i++ {
		for j := i; j > 0; j-- {
			left, right := ports[j-1], ports[j]
			if left.Port < right.Port || (left.Port == right.Port && left.Proto <= right.Proto) {
				break
			}
			ports[j-1], ports[j] = right, left
		}
	}
}

func (c *RemoteClient) SendConsoleInput(ctx context.Context, id, data string) error {
	channel, err := c.conn.openChannel(ctx, "apps.attach", map[string]any{"id": id, "mode": "stdin"},
		remoteChannelHandlers{})
	if err != nil {
		return err
	}
	defer channel.close()
	channel.sendInput([]byte(data))
	return nil
}

func (c *RemoteClient) GameRcon(ctx context.Context, gameID, command string, target games.RconTarget) (string, error) {
	result, err := callAs[struct {
		Output string `json:"output"`
	}](c, ctx, "game.rcon", map[string]any{"gameId": gameID, "command": command, "target": target}, 0)
	return result.Output, err
}

func (c *RemoteClient) TagImage(ctx context.Context, source, target string) error {
	_, err := c.conn.call(ctx, "images.tag", map[string]any{"source": source, "target": target}, 0, false)
	return remoteFailure(err)
}

func (c *RemoteClient) ImageDigest(ctx context.Context, image string) (*string, error) {
	result, err := callAs[struct {
		Digest *string `json:"digest"`
	}](c, ctx, "images.digest", map[string]any{"image": image}, 0)
	return result.Digest, err
}

func (c *RemoteClient) FsList(ctx context.Context, scope core.ScopeParam, path string) (wire.FileList, error) {
	return callAs[wire.FileList](c, ctx, "fs.list", map[string]any{"scope": scope, "path": path}, 0)
}

func (c *RemoteClient) FsRead(ctx context.Context, scope core.ScopeParam, path string) (wire.FileContent, error) {
	return callAs[wire.FileContent](c, ctx, "fs.read",
		map[string]any{"scope": scope, "path": path, "maxBytes": remoteReadBytes}, 0)
}

func (c *RemoteClient) FsWrite(ctx context.Context, scope core.ScopeParam, path, content string, createBackup bool) (*string, error) {
	result, err := callAs[struct {
		BackupPath *string `json:"backupPath"`
	}](c, ctx, "fs.write", map[string]any{
		"scope": scope, "path": path, "content": content, "createBackup": createBackup,
	}, 0)
	return result.BackupPath, err
}

func (c *RemoteClient) FsMkdir(ctx context.Context, scope core.ScopeParam, path string) error {
	_, err := c.conn.call(ctx, "fs.mkdir", map[string]any{"scope": scope, "path": path}, 0, false)
	return remoteFailure(err)
}

func (c *RemoteClient) FsRename(ctx context.Context, scope core.ScopeParam, from, to string) error {
	_, err := c.conn.call(ctx, "fs.rename", map[string]any{"scope": scope, "path": from, "to": to}, 0, false)
	return remoteFailure(err)
}

func (c *RemoteClient) FsDelete(ctx context.Context, scope core.ScopeParam, path string) error {
	_, err := c.conn.call(ctx, "fs.delete", map[string]any{"scope": scope, "path": path}, 0, false)
	return remoteFailure(err)
}

func (c *RemoteClient) FsZip(ctx context.Context, scope core.ScopeParam, path, to string) error {
	_, err := c.conn.call(ctx, "fs.zip", map[string]any{"scope": scope, "path": path, "to": to}, 0, false)
	return remoteFailure(err)
}

func (c *RemoteClient) FsUnzip(ctx context.Context, scope core.ScopeParam, path, to string) error {
	_, err := c.conn.call(ctx, "fs.unzip", map[string]any{"scope": scope, "path": path, "to": to}, 0, false)
	return remoteFailure(err)
}

func (c *RemoteClient) GameConfigRead(ctx context.Context, scope core.ScopeParam, path, format string) (core.GameConfigRead, error) {
	return callAs[core.GameConfigRead](c, ctx, "game.config.read",
		map[string]any{"scope": scope, "path": path, "format": format}, 0)
}

func (c *RemoteClient) GameConfigWrite(ctx context.Context, scope core.ScopeParam, path, format string, values map[string]string, dataTarget string) error {
	_, err := c.conn.call(ctx, "game.config.write",
		map[string]any{"scope": scope, "path": path, "format": format, "values": values, "dataTarget": dataTarget}, 0, false)
	return remoteFailure(err)
}

func (c *RemoteClient) BackupCreate(ctx context.Context, gameID string) (string, int64, error) {
	result, err := callAs[struct {
		Path  string `json:"path"`
		Bytes int64  `json:"bytes"`
	}](c, ctx, "backup.create", map[string]any{"gameId": gameID}, 0)
	return result.Path, result.Bytes, err
}

func (c *RemoteClient) BackupDelete(ctx context.Context, gameID, backupPath string) error {
	_, err := c.conn.call(ctx, "backup.delete", map[string]any{"gameId": gameID, "backupPath": backupPath}, 0, false)
	return remoteFailure(err)
}

func (c *RemoteClient) BackupPrune(ctx context.Context, gameID string, keep int) ([]string, error) {
	result, err := callAs[struct {
		Removed []string `json:"removed"`
	}](c, ctx, "backup.prune", map[string]any{"gameId": gameID, "keep": keep}, 0)
	return result.Removed, err
}

func (c *RemoteClient) BackupRestore(ctx context.Context, gameID, backupPath string) (*string, error) {
	result, err := callAs[struct {
		PreviousDataPath *string `json:"previousDataPath"`
	}](c, ctx, "backup.restore", map[string]any{"gameId": gameID, "backupPath": backupPath}, 0)
	return result.PreviousDataPath, err
}

func (c *RemoteClient) FsUpload(ctx context.Context, scope core.ScopeParam, path string, body io.Reader, size int64) error {
	done := make(chan error, 1)
	var once sync.Once
	settle := func(err error) { once.Do(func() { done <- err }) }
	var failure error
	channel, err := c.conn.openChannel(ctx, "fs.upload",
		map[string]any{"scope": scope, "path": path, "size": size},
		remoteChannelHandlers{
			OnFrame: func(frame wire.AgentChannelServerFrame) {
				if frame.T == "error" {
					failure = errors.New(frame.Message)
				}
			},
			OnClose: func(code int, reason string) {
				if code == 0 {
					settle(nil)
				} else if failure != nil {
					settle(failure)
				} else {
					settle(errors.New(reason))
				}
			},
		})
	if err != nil {
		return err
	}
	buf := make([]byte, 32*1024)
	for {
		n, readErr := body.Read(buf)
		if n > 0 {
			channel.sendInput(buf[:n])
		}
		if readErr != nil {
			if readErr == io.EOF {
				channel.end()
			} else {
				channel.close()
				return readErr
			}
			break
		}
	}
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		channel.close()
		return ctx.Err()
	}
}

func (c *RemoteClient) ComposeRun(ctx context.Context, stackName, stackDir, composeFile, envFile string, args []string, timeout time.Duration) (docker.ComposeResult, error) {
	if timeout == 0 {
		timeout = 10 * time.Minute
	}
	raw, err := c.conn.call(ctx, "stack.compose", map[string]any{
		"stackName": stackName, "stackDir": stackDir, "composeFile": composeFile,
		"envFile": envFile, "args": args, "timeoutMs": timeout.Milliseconds(),
	}, timeout+30*time.Second, true)
	if err != nil {
		return docker.ComposeResult{}, remoteFailure(err)
	}
	var answer struct {
		OK       bool   `json:"ok"`
		ExitCode *int   `json:"exitCode"`
		Output   string `json:"output"`
		TimedOut bool   `json:"timedOut"`
		Error    string `json:"error"`
	}
	if err := json.Unmarshal(raw, &answer); err != nil {
		return docker.ComposeResult{}, err
	}
	return docker.ComposeResult{
		OK: answer.OK, ExitCode: answer.ExitCode, Output: answer.Output,
		TimedOut: answer.TimedOut, Error: answer.Error,
	}, nil
}

func (c *RemoteClient) FsDownload(ctx context.Context, scope core.ScopeParam, path string, handlers core.DownloadHandlers) (func(), error) {
	var once sync.Once
	finish := func(err error) {
		once.Do(func() {
			if err != nil {
				handlers.OnError(err)
			} else {
				handlers.OnEnd()
			}
		})
	}
	channel, err := c.conn.openChannel(ctx, "fs.download",
		map[string]any{"scope": scope, "path": path},
		remoteChannelHandlers{
			OnData: handlers.OnData,
			OnFrame: func(frame wire.AgentChannelServerFrame) {
				if frame.T == "error" {
					finish(errors.New(frame.Message))
				}
			},
			OnClose: func(code int, reason string) {
				if code == 0 {
					finish(nil)
				} else {
					finish(errors.New(reason))
				}
			},
		})
	if err != nil {
		return nil, err
	}
	return func() {
		once.Do(func() {})
		channel.close()
	}, nil
}
