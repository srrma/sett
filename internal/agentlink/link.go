package agentlink

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/srrma/hearth/internal/agent"
	"github.com/srrma/hearth/internal/agent/rpc"
	"github.com/srrma/hearth/internal/security"
	"github.com/srrma/hearth/internal/wire"
)

const (
	HeartbeatMs        = 15_000
	HandshakeTimeoutMs = 15_000
)

type State string

const (
	StateStopped      State = "stopped"
	StateConnecting   State = "connecting"
	StateHandshaking  State = "handshaking"
	StateConnected    State = "connected"
	StateUnauthorized State = "unauthorized"
)

type Options struct {
	Hub   string
	Token string
	// HubKey is the hub's public key shown in the install command, if one was pinned there.
	HubKey       string
	DataDir      string
	AcceptNewHub bool
	Runtime      func() *agent.Runtime
	Log          func(line string)
	Reconnect    bool
}

type Link struct {
	options Options
	key     AgentKey
	paths   StatePaths

	mu          sync.Mutex
	state       State
	stopped     bool
	token       string
	conn        *websocket.Conn
	cancel      context.CancelFunc
	readyWaiter []chan error
}

func New(options Options) (*Link, error) {
	if options.Log == nil {
		options.Log = func(string) {}
	}
	paths := AgentStatePaths(options.DataDir)
	if err := ensureDir(paths.KeyDir); err != nil {
		return nil, err
	}
	key, err := LoadOrCreateAgentKey(paths.KeyDir)
	if err != nil {
		return nil, err
	}
	return &Link{options: options, key: key, paths: paths, state: StateStopped, token: strings.TrimSpace(options.Token)}, nil
}

func ensureDir(dir string) error {
	return os.MkdirAll(dir, 0o700)
}

func (l *Link) AgentKey() AgentKey { return l.key }

func (l *Link) State() State {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.state
}

func (l *Link) setState(state State) {
	l.mu.Lock()
	l.state = state
	l.mu.Unlock()
}

func (l *Link) log(line string) { l.options.Log(line) }

func hubURL(hub string) (string, error) {
	trimmed := strings.TrimRight(hub, "/")
	switch {
	case strings.HasPrefix(trimmed, "https://"):
		return "wss://" + strings.TrimPrefix(trimmed, "https://") + "/api/v1/agent", nil
	case strings.HasPrefix(trimmed, "http://"):
		return "ws://" + strings.TrimPrefix(trimmed, "http://") + "/api/v1/agent", nil
	case strings.HasPrefix(trimmed, "ws://"), strings.HasPrefix(trimmed, "wss://"):
		return trimmed + "/api/v1/agent", nil
	}
	return "", fmt.Errorf("Hearth cannot use %q as a hub address. Use http:// or https://.", hub)
}

func (l *Link) Start() {
	l.mu.Lock()
	if l.state != StateStopped && l.state != StateUnauthorized {
		l.mu.Unlock()
		return
	}
	l.stopped = false
	ctx, cancel := context.WithCancel(context.Background())
	l.cancel = cancel
	l.mu.Unlock()
	go l.run(ctx)
}

func (l *Link) Stop() {
	l.mu.Lock()
	l.stopped = true
	cancel := l.cancel
	conn := l.conn
	waiters := l.readyWaiter
	l.readyWaiter = nil
	l.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if conn != nil {
		_ = conn.CloseNow()
	}
	for _, waiter := range waiters {
		waiter <- errors.New("Agent stopped.")
	}
	l.setState(StateStopped)
}

func (l *Link) run(ctx context.Context) {
	attempt := 0
	triedStoredToken := false
	for {
		if ctx.Err() != nil {
			return
		}
		l.setState(StateConnecting)
		url, err := hubURL(l.options.Hub)
		if err != nil {
			l.log(err.Error())
			l.setState(StateStopped)
			l.settleReady(err)
			return
		}
		conn, statusCode, err := l.dial(ctx, url)
		if err != nil {
			if statusCode == 401 {
				stored := ReadHostToken(l.paths.HostToken)
				if stored != "" && stored != l.token && !triedStoredToken {
					triedStoredToken = true
					l.token = stored
					continue
				}
				l.log("Hearth refused this machine (401). Add the machine again to get a new token.")
				l.setState(StateUnauthorized)
				l.settleReady(errors.New("Hearth refused this machine (401)."))
				return
			}
			l.settleReady(err)
			if !l.options.Reconnect {
				return
			}
			delay := rpc.ReconnectDelay(attempt, nil)
			attempt++
			l.log(fmt.Sprintf("Hearth is not reachable right now. Trying again in %d s.", int(delay.Seconds())))
			select {
			case <-ctx.Done():
				return
			case <-time.After(delay):
				continue
			}
		}
		readyAt := time.Now()
		err = l.session(ctx, conn)
		if err != nil && ctx.Err() == nil {
			l.log("Disconnected: " + err.Error())
		}
		if time.Since(readyAt) > 30*time.Second {
			attempt = 0
		}
		if ctx.Err() != nil {
			return
		}
		if !l.options.Reconnect {
			return
		}
		attempt++
		delay := rpc.ReconnectDelay(attempt, nil)
		l.log(fmt.Sprintf("Hearth is not reachable right now. Trying again in %d s.", int(delay.Seconds())))
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
		}
	}
}

func (l *Link) settleReady(err error) {
	l.mu.Lock()
	waiters := l.readyWaiter
	l.readyWaiter = nil
	l.mu.Unlock()
	for _, waiter := range waiters {
		waiter <- err
	}
}

func (l *Link) dial(ctx context.Context, url string) (*websocket.Conn, int, error) {
	header := http.Header{}
	header.Set("x-hearth-token", l.token)
	header.Set("x-hearth-agent-key", l.key.PublicKeyBase64)
	header.Set("x-hearth-protocol", strconv.Itoa(wire.AgentProtocol))
	dialCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	conn, response, err := websocket.Dial(dialCtx, url, &websocket.DialOptions{
		HTTPHeader: header, Subprotocols: []string{wire.AgentSubprotocol},
	})
	if err != nil {
		status := 0
		if response != nil {
			status = response.StatusCode
		}
		return nil, status, err
	}
	conn.SetReadLimit(1024 * 1024)
	l.mu.Lock()
	l.conn = conn
	l.mu.Unlock()
	return conn, 0, nil
}

type handshakeFrame struct {
	Type      string         `json:"type"`
	Nonce     string         `json:"nonce"`
	HubKey    string         `json:"hubKey"`
	Signature string         `json:"signature"`
	HostID    string         `json:"hostId"`
	Protocol  int            `json:"protocol"`
	HostToken string         `json:"hostToken"`
	Host      *wire.HostInfo `json:"host"`
}

func (l *Link) session(ctx context.Context, conn *websocket.Conn) error {
	l.setState(StateHandshaking)
	defer func() {
		l.mu.Lock()
		if l.conn == conn {
			l.conn = nil
		}
		l.mu.Unlock()
		_ = conn.CloseNow()
	}()

	var writeMu sync.Mutex
	writeText := func(text string) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		writeCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		defer cancel()
		return conn.Write(writeCtx, websocket.MessageText, []byte(text))
	}
	writeBinary := func(frame []byte) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		writeCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		defer cancel()
		return conn.Write(writeCtx, websocket.MessageBinary, frame)
	}

	handshakeCtx, cancel := context.WithTimeout(ctx, HandshakeTimeoutMs*time.Millisecond)
	defer cancel()

	_, data, err := conn.Read(handshakeCtx)
	if err != nil {
		return err
	}
	var challenge handshakeFrame
	if err := json.Unmarshal(data, &challenge); err != nil || challenge.Type != "challenge" {
		return errors.New("Hearth sent an incomplete challenge.")
	}
	if challenge.Nonce == "" || challenge.HubKey == "" {
		return errors.New("Hearth sent an incomplete challenge.")
	}
	challengeKey, err := HubKeyObject(challenge.HubKey)
	if err != nil {
		return err
	}

	// The key this agent already trusts: the one from the install command, or
	// else the one pinned on first sight.
	var trusted []byte
	if l.options.HubKey != "" && !l.options.AcceptNewHub {
		expected, err := HubKeyObject(l.options.HubKey)
		if err != nil {
			return err
		}
		if !bytesEqual(expected, challengeKey) {
			l.setState(StateUnauthorized)
			l.settleReady(ErrHubKeyChanged)
			return ErrHubKeyChanged
		}
		trusted = expected
	} else if PinnedHubKey(l.paths.HubPin) == challenge.HubKey {
		trusted = challengeKey
	}
	// Matching the key is not proof: a public key can be copied into any
	// challenge, and only the holder of the private key can sign it.
	proven := false
	if trusted != nil {
		proven = security.VerifyAgentNonce(trusted, challenge.Nonce, challenge.Signature)
	} else {
		proven = challenge.Signature == "" || security.VerifyAgentNonce(challengeKey, challenge.Nonce, challenge.Signature)
	}
	if !proven {
		l.setState(StateUnauthorized)
		l.settleReady(ErrHubNotProven)
		return ErrHubNotProven
	}
	if err := PinHubKey(l.paths.HubPin, challenge.HubKey, l.options.AcceptNewHub); err != nil {
		return err
	}

	runtime := l.options.Runtime()
	metadata, err := runtime.Metadata(ctx)
	if err != nil {
		return err
	}
	auth := map[string]any{
		"type":      "auth",
		"nonce":     challenge.Nonce,
		"signature": security.SignNonce(l.key.Private, challenge.Nonce),
		"host":      metadata,
	}
	encoded, _ := json.Marshal(auth)
	if err := writeText(string(encoded)); err != nil {
		return err
	}

	_, data, err = conn.Read(handshakeCtx)
	if err != nil {
		return err
	}
	var ready handshakeFrame
	if err := json.Unmarshal(data, &ready); err != nil || ready.Type != "ready" {
		return errors.New("Hearth sent an unexpected handshake message.")
	}
	if ready.Protocol != wire.AgentProtocol {
		return fmt.Errorf(
			"This agent speaks protocol %d, but Hearth answered with %d. Update one of them.",
			wire.AgentProtocol, ready.Protocol,
		)
	}
	if ready.HostToken != "" {
		l.token = ready.HostToken
		if err := WritePrivate(l.paths.HostToken, ready.HostToken+"\n"); err != nil {
			l.log("Could not save the machine token: " + err.Error())
		}
	}

	dispatcher := rpc.NewDispatcher(rpc.DispatcherOptions{
		Handlers:    runtime.Handlers(),
		LongRunning: agent.LongRunning(),
		SendText:    func(text string) { _ = writeText(text) },
		SendBinary:  func(frame []byte) { _ = writeBinary(frame) },
	})
	defer dispatcher.Close()

	l.setState(StateConnected)
	l.settleReady(nil)

	go func() {
		ticker := time.NewTicker(HeartbeatMs * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				pingCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
				err := conn.Ping(pingCtx)
				cancel()
				if err != nil {
					_ = conn.CloseNow()
					return
				}
			}
		}
	}()

	for {
		kind, data, err := conn.Read(ctx)
		if err != nil {
			return err
		}
		if kind == websocket.MessageBinary {
			dispatcher.HandleBinary(data)
		} else {
			dispatcher.HandleText(data)
		}
	}
}

func (l *Link) WaitForReady(ctx context.Context, timeout time.Duration) error {
	l.mu.Lock()
	if l.state == StateConnected {
		l.mu.Unlock()
		return nil
	}
	if l.state == StateStopped && l.stopped {
		l.mu.Unlock()
		return errors.New("Agent stopped.")
	}
	waiter := make(chan error, 1)
	l.readyWaiter = append(l.readyWaiter, waiter)
	l.mu.Unlock()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case err := <-waiter:
		return err
	case <-timer.C:
		return errors.New("Timed out waiting for Hearth.")
	case <-ctx.Done():
		return ctx.Err()
	}
}

func bytesEqual(a, b []byte) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}
