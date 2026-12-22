package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	"github.com/srrma/hearth/internal/agent/docker"
	"github.com/srrma/hearth/internal/core"
	"github.com/srrma/hearth/internal/security"
	"github.com/srrma/hearth/internal/wire"
)

type streamQuery struct {
	Kind   string
	HostID string
	AppID  string
	GameID string
	Tail   int
	Mode   string
	Text   bool
}

type streamSocket struct {
	conn    *websocket.Conn
	ctx     context.Context
	writeMu sync.Mutex
}

func (s *streamSocket) sendText(frame any) error {
	encoded, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	return s.write(websocket.MessageText, encoded)
}

func (s *streamSocket) sendBinary(channel byte, data []byte) error {
	return s.write(websocket.MessageBinary, wire.EncodeStreamFrame(uint32(channel), data))
}

func (s *streamSocket) write(kind websocket.MessageType, data []byte) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	ctx, cancel := context.WithTimeout(s.ctx, 10*time.Second)
	defer cancel()
	return s.conn.Write(ctx, kind, data)
}

func (s *streamSocket) close(code int, reason string) {
	if len(reason) > 120 {
		reason = reason[:117] + "..."
	}
	_ = s.conn.Close(websocket.StatusCode(code), reason)
}

func (s *Server) streamSocket(w http.ResponseWriter, r *http.Request) error {
	if !sameOrigin(r) {
		return forbidden("This page may not open that connection.")
	}
	query := streamQuery{Tail: 200}
	values := r.URL.Query()
	query.Kind = values.Get("kind")
	query.HostID = values.Get("hostId")
	query.AppID = values.Get("appId")
	query.GameID = values.Get("gameId")
	query.Mode = values.Get("mode")
	query.Text = values.Get("text") == "1"
	if tail, ok := atoi(values.Get("tail")); ok {
		query.Tail = tail
	}

	required := wire.RoleViewer
	if query.Kind == "terminal" {
		required = wire.RoleAdmin
	}
	user, err := s.requireUser(r, required)
	if err != nil {
		var apiErr *APIError
		if errors.As(err, &apiErr) && apiErr.Status == http.StatusForbidden {
			return forbidden("Your account cannot open that connection.")
		}
		return apiError(http.StatusUnauthorized, "UNAUTHENTICATED", "Sign in to continue.")
	}

	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return nil
	}
	conn.SetReadLimit(1024 * 1024)
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	socket := &streamSocket{conn: conn, ctx: ctx}
	defer conn.CloseNow()

	switch query.Kind {
	case "gamelog":
		if query.GameID == "" {
			socket.close(4404, "That stream has nothing attached to it.")
			return nil
		}
		s.handleGameConsole(socket, user, query, s.clientIP(r))
	case "logs", "terminal":
		if query.AppID == "" {
			socket.close(4404, "That stream has nothing attached to it.")
			return nil
		}
		services := s.app.Registry.ForApp(query.AppID)
		if services == nil {
			socket.close(4404, "That app is gone.")
			return nil
		}
		app, err := services.Apps.Find(query.AppID)
		if err != nil || app == nil {
			socket.close(4404, "That app is gone.")
			return nil
		}
		if !services.Connected {
			_ = socket.sendText(wire.StreamServerFrame{T: "error", Code: "AGENT_OFFLINE", Message: "That machine is not connected right now."})
			socket.close(1011, "agent offline")
			return nil
		}
		if app.State != wire.AppStateRunning {
			_ = socket.sendText(wire.StreamServerFrame{T: "error", Code: "APP_NOT_RUNNING", Message: app.Name + " is not running, so it has no live connection."})
			socket.close(1000, "not running")
			return nil
		}
		if query.Kind == "terminal" {
			mode := docker.TerminalExec
			if query.Mode == "attach" {
				mode = docker.TerminalAttach
			}
			s.handleTerminal(socket, services.Client, *app, mode, query.Text)
		} else {
			s.handleLogs(socket, services.Client, query.AppID, query.Tail)
		}
	default:
		socket.close(4404, "That kind of live connection is not available.")
	}
	return nil
}

func (s *Server) handleLogs(socket *streamSocket, client core.AgentClient, appID string, tail int) {
	_ = socket.sendText(wire.StreamServerFrame{T: "ready", Channel: 1, Mode: "log"})
	follower, err := client.FollowAppLogs(socket.ctx, appID, tail, docker.FollowHandlers{
		OnLine: func(line wire.AppLogLine) {
			channel := byte(1)
			if line.Stream == "stderr" {
				channel = 2
			}
			_ = socket.sendBinary(channel, []byte(line.Text))
		},
		OnEnd: func() {
			_ = socket.sendText(wire.StreamServerFrame{T: "exit", Code: 0, Reason: "log-ended"})
			socket.close(1000, "done")
		},
		OnError: func(err error) {
			_ = socket.sendText(wire.StreamServerFrame{T: "exit", Code: 1011, Reason: err.Error()})
			socket.close(1011, "upstream")
		},
	})
	if err != nil {
		_ = socket.sendText(wire.StreamServerFrame{T: "error", Code: "DOCKER_UNREACHABLE", Message: "That app stopped answering just now."})
		socket.close(1011, "upstream")
		return
	}
	defer follower.Stop()
	for {
		kind, data, err := socket.conn.Read(socket.ctx)
		if err != nil {
			return
		}
		if kind != websocket.MessageText {
			continue
		}
		var frame wire.StreamClientFrame
		if json.Unmarshal(data, &frame) != nil {
			continue
		}
		if frame.T == "close" {
			follower.Stop()
			socket.close(1000, "closed by the page")
			return
		}
	}
}

// handleGameConsole: a viewer gets the live log and nothing else; only an
// operator's command frames reach the game. The check is per frame, because
// the page hiding the input box is a convenience and not a boundary.
func (s *Server) handleGameConsole(socket *streamSocket, user *security.SessionUser, query streamQuery, ip string) {
	games, err := s.localGames()
	if err != nil {
		_ = socket.sendText(wire.StreamServerFrame{T: "error", Code: "GAMES_UNAVAILABLE", Message: "Game servers are not available on this machine."})
		socket.close(1011, "games unavailable")
		return
	}
	game, err := games.Find(query.GameID)
	if err != nil {
		socket.close(4404, "That game is gone.")
		return
	}
	if game.State != wire.GameStateRunning {
		_ = socket.sendText(wire.StreamServerFrame{T: "error", Code: "GAME_NOT_RUNNING", Message: game.Name + " is not running, so it has no live console."})
		socket.close(1000, "not running")
		return
	}
	stack := games.StackForGame(query.GameID)
	if stack == nil {
		socket.close(4404, "That game is gone.")
		return
	}
	var childID string
	if err := s.app.DB.QueryRow(`SELECT id FROM apps WHERE stack_id = ? AND name = ?`, stack.ID, "hearth-"+stack.Name).Scan(&childID); err != nil {
		socket.close(4404, "That game has no server container yet.")
		return
	}
	services := s.app.Registry.Get(core.LocalHostID)
	if services == nil {
		socket.close(1011, "games unavailable")
		return
	}
	_ = socket.sendText(wire.StreamServerFrame{T: "ready", Channel: 1, Mode: string(game.ConsoleMode), Echo: true})
	follower, err := services.Client.FollowAppLogs(socket.ctx, childID, query.Tail, docker.FollowHandlers{
		OnLine: func(line wire.AppLogLine) {
			channel := byte(1)
			if line.Stream == "stderr" {
				channel = 2
			}
			_ = socket.sendBinary(channel, []byte(line.Text))
		},
		OnEnd: func() {
			_ = socket.sendText(wire.StreamServerFrame{T: "exit", Code: 0, Reason: "log-ended"})
			socket.close(1000, "done")
		},
		OnError: func(err error) {
			_ = socket.sendText(wire.StreamServerFrame{T: "exit", Code: 1011, Reason: err.Error()})
			socket.close(1011, "upstream")
		},
	})
	if err != nil {
		_ = socket.sendText(wire.StreamServerFrame{T: "error", Code: "DOCKER_UNREACHABLE", Message: "That game stopped answering just now."})
		socket.close(1011, "upstream")
		return
	}
	defer follower.Stop()

	canCommand := roleAtLeast(user.Role, wire.RoleOperator)
	meta := core.GameMeta{UserID: &user.ID, IP: strPointer(ip)}
	for {
		kind, data, err := socket.conn.Read(socket.ctx)
		if err != nil {
			return
		}
		if kind != websocket.MessageText {
			continue
		}
		var frame wire.GameConsoleClientFrame
		if json.Unmarshal(data, &frame) != nil {
			continue
		}
		if frame.T == "close" {
			follower.Stop()
			socket.close(1000, "closed by the page")
			return
		}
		if frame.T != "command" || len(frame.D) == 0 || len(frame.D) > 1000 {
			continue
		}
		if !canCommand {
			_ = socket.sendText(wire.GameConsoleServerFrame{T: "error", Code: "FORBIDDEN", Message: "Your account can watch this console but cannot type into it."})
			continue
		}
		command := frame.D
		go func() {
			result, err := games.Command(socket.ctx, query.GameID, command, meta)
			if err != nil {
				message := "The server did not answer that command."
				code := "COMMAND_FAILED"
				var rate *core.GameRateLimited
				if errors.As(err, &rate) {
					code = "RATE_LIMITED"
				}
				var known interface{ Error() string }
				if errors.As(err, &known) {
					message = known.Error()
				}
				_ = socket.sendText(wire.GameConsoleServerFrame{T: "error", Code: code, Message: message})
				return
			}
			if result.Output != nil {
				_ = socket.sendText(wire.GameConsoleServerFrame{T: "out", D: *result.Output})
			}
		}()
	}
}

func (s *Server) handleTerminal(socket *streamSocket, client core.AgentClient, app wire.AppSummary, mode docker.TerminalMode, textMode bool) {
	var (
		session docker.TerminalSession
		mu      sync.Mutex
		closed  bool
		ready   atomic.Bool
	)
	cleanup := func() {
		mu.Lock()
		defer mu.Unlock()
		if closed {
			return
		}
		closed = true
		session.Close()
	}
	handlers := docker.TerminalHandlers{
		OnData: func(channel byte, data []byte) {
			if !ready.Load() {
				return
			}
			_ = socket.sendBinary(channel, data)
			if textMode {
				_ = socket.sendText(wire.StreamServerFrame{T: "out", D: string(data)})
			}
		},
		OnEnd: func(code int, reason string) {
			_ = socket.sendText(wire.StreamServerFrame{T: "exit", Code: code, Reason: reason})
			cleanup()
			socket.close(1000, "done")
		},
		OnError: func(error) {
			message := "The shell stopped answering."
			if mode == docker.TerminalAttach {
				message = "The console stopped answering."
			}
			_ = socket.sendText(wire.StreamServerFrame{T: "error", Code: "TERMINAL_UNAVAILABLE", Message: message})
			cleanup()
			socket.close(1011, "upstream")
		},
	}
	opened, err := client.OpenTerminalApp(socket.ctx, app.ID, mode, handlers)
	if err != nil {
		_ = socket.sendText(wire.StreamServerFrame{T: "error", Code: "TERMINAL_UNAVAILABLE", Message: "The shell could not be opened right now."})
		socket.close(1011, "upstream")
		return
	}
	mu.Lock()
	session = opened
	mu.Unlock()
	defer cleanup()

	_ = socket.sendText(wire.StreamServerFrame{T: "ready", Channel: 1, Mode: "stdin", Echo: true})
	ready.Store(true)
	if !session.CanResize {
		_ = socket.sendText(wire.StreamServerFrame{T: "info", D: "Attached to " + app.Name + ". Console size is fixed for this container."})
	}
	applyInput := func(text string, confirmed bool) {
		mu.Lock()
		active := !closed
		current := session
		mu.Unlock()
		if !active {
			return
		}
		if mode == docker.TerminalAttach {
			checked, blocked := docker.SanitizeAttachInput(text, confirmed)
			if blocked {
				_ = socket.sendText(wire.StreamServerFrame{T: "info", D: "Ctrl-C was not sent. Confirm first if you want to stop the server."})
			}
			if checked != "" {
				current.Write(checked)
			}
		} else {
			current.Write(text)
		}
	}
	for {
		kind, data, err := socket.conn.Read(socket.ctx)
		if err != nil {
			return
		}
		if kind == websocket.MessageBinary {
			channelID, payload, err := wire.DecodeStreamFrame(data)
			if err == nil && (channelID == 0 || channelID == 1) {
				applyInput(string(payload), false)
			}
			continue
		}
		var frame wire.StreamClientFrame
		if json.Unmarshal(data, &frame) != nil {
			continue
		}
		switch frame.T {
		case "resize":
			if session.CanResize && frame.Cols <= 1000 && frame.Rows <= 1000 && frame.Cols > 0 && frame.Rows > 0 {
				_ = session.Resize(frame.Cols, frame.Rows)
			}
		case "in":
			applyInput(frame.D, frame.Confirm)
		case "command":
			line := frame.D
			if line != "" && line[len(line)-1] != '\n' {
				line += "\n"
			}
			applyInput(line, false)
		case "close":
			cleanup()
			socket.close(1000, "closed by the page")
			return
		}
	}
}
