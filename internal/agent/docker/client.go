package docker

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/srrma/sett/internal/wire"
)

type Options struct {
	SocketPath string
	Host       string
	Port       int
	// RequestTimeout: a wedged daemon must fail a call instead of holding a
	// route or a lock.
	RequestTimeout time.Duration
}

type LogOptions struct {
	Tail *int
}

type FollowHandlers struct {
	OnLine  func(line wire.AppLogLine)
	OnEnd   func()
	OnError func(err error)
}

type LogFollower interface {
	Stop()
}

// Client is Sett's whole view of Docker. Every call is bounded except the
// deliberately streaming ones (follow logs, attach).
type Client struct {
	http    *http.Client
	base    string
	timeout time.Duration

	mu     sync.Mutex
	totals map[string]totals
}

type totals struct {
	ts    int64
	rx    uint64
	tx    uint64
	read  uint64
	write uint64
}

func NewClient(options Options) *Client {
	if options.SocketPath == "" && options.Host == "" {
		options.SocketPath = "/var/run/docker.sock"
	}
	if options.RequestTimeout == 0 {
		options.RequestTimeout = 15 * time.Second
	}
	var (
		network = "unix"
		address = options.SocketPath
		base    = "http://docker"
	)
	if options.Host != "" {
		network = "tcp"
		port := options.Port
		if port == 0 {
			port = 2375
		}
		address = net.JoinHostPort(options.Host, strconv.Itoa(port))
		base = "http://" + address
	}
	dialer := &net.Dialer{}
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dialer.DialContext(ctx, network, address)
		},
		MaxIdleConns: 16,
	}
	return &Client{
		http:    &http.Client{Transport: transport},
		base:    base,
		timeout: options.RequestTimeout,
		totals:  map[string]totals{},
	}
}

type APIError struct {
	Status  int
	Message string
}

func (e APIError) Error() string { return e.Message }

var ErrDockerTimeout = errors.New("Docker did not answer in time.")

func (c *Client) do(ctx context.Context, method, path string, query url.Values, body any, timeout time.Duration) (*http.Response, error) {
	if timeout == 0 {
		timeout = c.timeout
	}
	cancel := context.CancelFunc(func() {})
	if timeout > 0 {
		ctx, cancel = context.WithTimeout(ctx, timeout)
	}
	target := c.base + path
	if len(query) > 0 {
		target += "?" + query.Encode()
	}
	var reader io.Reader
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			cancel()
			return nil, err
		}
		reader = strings.NewReader(string(encoded))
	}
	req, err := http.NewRequestWithContext(ctx, method, target, reader)
	if err != nil {
		cancel()
		return nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.http.Do(req)
	if err != nil {
		cancel()
		if ctx.Err() == context.DeadlineExceeded {
			return nil, ErrDockerTimeout
		}
		return nil, err
	}
	if resp.StatusCode >= 400 && resp.StatusCode != http.StatusNotModified {
		defer resp.Body.Close()
		message := dockerMessage(resp)
		cancel()
		return nil, APIError{Status: resp.StatusCode, Message: message}
	}
	// The deadline covers reading the body, so it is cancelled when the
	// caller closes it, not when this function returns.
	resp.Body = &bodyWithCancel{ReadCloser: resp.Body, cancel: cancel}
	return resp, nil
}

type bodyWithCancel struct {
	io.ReadCloser
	cancel context.CancelFunc
}

func (b *bodyWithCancel) Close() error {
	err := b.ReadCloser.Close()
	b.cancel()
	return err
}

func dockerMessage(resp *http.Response) string {
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
	var body struct {
		Message string `json:"message"`
	}
	if json.Unmarshal(raw, &body) == nil && body.Message != "" {
		return body.Message
	}
	text := strings.TrimSpace(string(raw))
	if text == "" {
		text = resp.Status
	}
	return text
}

func (c *Client) Ping(ctx context.Context) (ok bool, message string) {
	resp, err := c.do(ctx, http.MethodGet, "/_ping", nil, nil, 5*time.Second)
	if err != nil {
		return false, err.Error()
	}
	resp.Body.Close()
	return true, ""
}

func (c *Client) List(ctx context.Context) ([]ContainerSummary, error) {
	resp, err := c.do(ctx, http.MethodGet, "/containers/json", url.Values{"all": {"1"}}, nil, 0)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	var raw []rawContainer
	if err := json.NewDecoder(resp.Body).Decode(&raw); err != nil {
		return nil, err
	}
	out := make([]ContainerSummary, 0, len(raw))
	for i := range raw {
		out = append(out, mapSummary(&raw[i]))
	}
	return out, nil
}

func (c *Client) Inspect(ctx context.Context, id string) (ContainerDetail, error) {
	resp, err := c.do(ctx, http.MethodGet, "/containers/"+id+"/json", nil, nil, 0)
	if err != nil {
		return ContainerDetail{}, err
	}
	defer resp.Body.Close()
	var raw rawContainer
	if err := json.NewDecoder(resp.Body).Decode(&raw); err != nil {
		return ContainerDetail{}, err
	}
	detail := mapDetail(&raw)
	detail.TTY = raw.Config.Tty
	return detail, nil
}

func (c *Client) startStop(ctx context.Context, method, path string, query url.Values) error {
	resp, err := c.do(ctx, method, path, query, nil, 0)
	if err != nil {
		return err
	}
	resp.Body.Close()
	// A 304 from start, stop, pause or unpause means the container was already
	// in that state: the cache was stale and the request is already true.
	return nil
}

func (c *Client) Start(ctx context.Context, id string) error {
	return c.startStop(ctx, http.MethodPost, "/containers/"+id+"/start", nil)
}

func (c *Client) Stop(ctx context.Context, id string, timeoutSeconds int) error {
	return c.startStop(ctx, http.MethodPost, "/containers/"+id+"/stop",
		url.Values{"t": {strconv.Itoa(timeoutSeconds)}})
}

func (c *Client) Restart(ctx context.Context, id string, timeoutSeconds int) error {
	return c.startStop(ctx, http.MethodPost, "/containers/"+id+"/restart",
		url.Values{"t": {strconv.Itoa(timeoutSeconds)}})
}

func (c *Client) Pause(ctx context.Context, id string) error {
	return c.startStop(ctx, http.MethodPost, "/containers/"+id+"/pause", nil)
}

func (c *Client) Unpause(ctx context.Context, id string) error {
	return c.startStop(ctx, http.MethodPost, "/containers/"+id+"/unpause", nil)
}

func (c *Client) Remove(ctx context.Context, id string, force bool) error {
	query := url.Values{}
	if force {
		query.Set("force", "1")
	}
	// Never `v`: volumes are the user's data.
	resp, err := c.do(ctx, http.MethodDelete, "/containers/"+id, query, nil, 0)
	if err != nil {
		return err
	}
	resp.Body.Close()
	c.mu.Lock()
	delete(c.totals, id)
	c.mu.Unlock()
	return nil
}

func clampTail(tail *int) int {
	if tail == nil {
		return 200
	}
	value := *tail
	// 0 is a real request: no history, only what happens next (a reconnecting
	// console must not replay the log it already showed).
	if value <= 0 {
		return 0
	}
	if value > 5000 {
		return 5000
	}
	return value
}

func (c *Client) Logs(ctx context.Context, id string, options LogOptions) ([]wire.AppLogLine, error) {
	detail, err := c.Inspect(ctx, id)
	if err != nil {
		return nil, err
	}
	query := url.Values{
		"stdout": {"1"}, "stderr": {"1"}, "timestamps": {"0"},
		"tail": {strconv.Itoa(clampTail(options.Tail))},
	}
	resp, err := c.do(ctx, http.MethodGet, "/containers/"+id+"/logs", query, nil, 0)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 32*1024*1024))
	if err != nil {
		return nil, err
	}
	return DemuxDockerLog(raw, detail.TTY), nil
}

type logFollower struct {
	stop func()
}

func (f *logFollower) Stop() { f.stop() }

func (c *Client) FollowLogs(ctx context.Context, id string, options LogOptions, handlers FollowHandlers) (LogFollower, error) {
	detail, err := c.Inspect(ctx, id)
	if err != nil {
		return nil, err
	}
	query := url.Values{
		"follow": {"1"}, "stdout": {"1"}, "stderr": {"1"}, "timestamps": {"0"},
		"tail": {strconv.Itoa(clampTail(options.Tail))},
	}
	// No timeout applies here: an idle app may be silent for hours. The caller
	// closes the follower when its socket goes away.
	streamCtx, cancel := context.WithCancel(ctx)
	resp, err := c.do(streamCtx, http.MethodGet, "/containers/"+id+"/logs", query, nil, -1)
	if err != nil {
		cancel()
		return nil, err
	}

	var once sync.Once
	finish := func(err error) {
		once.Do(func() {
			cancel()
			resp.Body.Close()
			if err != nil {
				if handlers.OnError != nil {
					handlers.OnError(err)
				}
				return
			}
			if handlers.OnEnd != nil {
				handlers.OnEnd()
			}
		})
	}

	decoder := NewLogDecoder(detail.TTY, handlers.OnLine)
	go func() {
		buf := make([]byte, 32*1024)
		for {
			n, readErr := resp.Body.Read(buf)
			if n > 0 {
				decoder.Push(buf[:n])
			}
			if readErr != nil {
				decoder.End()
				if readErr == io.EOF {
					finish(nil)
				} else {
					finish(readErr)
				}
				return
			}
		}
	}()

	return &logFollower{stop: func() { finish(nil) }}, nil
}

func (c *Client) StatsOnce(ctx context.Context, id string) (ContainerStat, error) {
	now := time.Now().UnixMilli()
	c.mu.Lock()
	for key, value := range c.totals {
		// A container removed outside Sett never calls Remove(), so drop
		// counters nobody has read for an hour.
		if now-value.ts > 60*60*1000 {
			delete(c.totals, key)
		}
	}
	c.mu.Unlock()

	query := url.Values{"stream": {"false"}, "one-shot": {"true"}}
	resp, err := c.do(ctx, http.MethodGet, "/containers/"+id+"/stats", query, nil, 0)
	if err != nil {
		return ContainerStat{}, err
	}
	defer resp.Body.Close()
	var raw rawStats
	if err := json.NewDecoder(resp.Body).Decode(&raw); err != nil {
		return ContainerStat{}, err
	}
	stat := MapStats(raw, now, hostMemoryBytes())

	c.mu.Lock()
	previous, seen := c.totals[id]
	c.totals[id] = totals{ts: now, rx: stat.RxTotal, tx: stat.TxTotal, read: stat.ReadTotal, write: stat.WriteTotal}
	c.mu.Unlock()

	// Docker reports counters, not rates. A restart resets them, so a negative
	// delta is treated as no traffic rather than a huge spike.
	seconds := 0.0
	if seen {
		seconds = float64(now-previous.ts) / 1000
	}
	rate := func(current, before uint64) float64 {
		if !seen || seconds < 0.5 || current < before {
			return 0
		}
		return float64(current-before) / seconds
	}
	stat.NetRxBps = rate(stat.RxTotal, previous.rx)
	stat.NetTxBps = rate(stat.TxTotal, previous.tx)
	stat.BlkReadBps = rate(stat.ReadTotal, previous.read)
	stat.BlkWriteBps = rate(stat.WriteTotal, previous.write)
	return stat, nil
}

func hostMemoryBytes() uint64 {
	data, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return 0
	}
	for _, line := range strings.Split(string(data), "\n") {
		if strings.HasPrefix(line, "MemTotal:") {
			fields := strings.Fields(line)
			if len(fields) >= 2 {
				if kb, err := strconv.ParseUint(fields[1], 10, 64); err == nil {
					return kb * 1024
				}
			}
		}
	}
	return 0
}

func (c *Client) ImageDigest(ctx context.Context, image string) *string {
	resp, err := c.do(ctx, http.MethodGet, "/images/"+image+"/json", nil, nil, 0)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	var info struct {
		RepoDigests []string `json:"RepoDigests"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&info); err != nil || len(info.RepoDigests) == 0 {
		return nil
	}
	digest := info.RepoDigests[0]
	return &digest
}

// TagImage points a tag at an image already on this machine (rollback).
func (c *Client) TagImage(ctx context.Context, source, target string) error {
	name := target
	if before, _, ok := strings.Cut(target, "@"); ok {
		name = before
	}
	if name == "" {
		return errors.New("That image name is not usable.")
	}
	slash := strings.LastIndex(name, "/")
	colon := strings.LastIndex(name, ":")
	repo, tag := name, "latest"
	if colon > slash {
		repo, tag = name[:colon], name[colon+1:]
	}
	resp, err := c.do(ctx, http.MethodPost, "/images/"+source+"/tag",
		url.Values{"repo": {repo}, "tag": {tag}}, nil, 0)
	if err != nil {
		return err
	}
	resp.Body.Close()
	return nil
}

// OpenTerminal starts an exec shell, or attaches to the container's own
// console. The returned session is closed exactly once by the caller.
func (c *Client) OpenTerminal(ctx context.Context, id string, mode TerminalMode, handlers TerminalHandlers) (TerminalSession, error) {
	var (
		conn   net.Conn
		reader *bufio.Reader
		tty    = true
		execID string
	)

	if mode == TerminalExec {
		created, err := c.do(ctx, http.MethodPost, "/containers/"+id+"/exec", nil, map[string]any{
			"Cmd":          []string{"/bin/sh", "-c", "command -v bash >/dev/null && exec bash || exec sh"},
			"AttachStdout": true,
			"AttachStderr": true,
			"AttachStdin":  true,
			"Tty":          true,
		}, 0)
		if err != nil {
			return TerminalSession{}, err
		}
		var body struct {
			ID string `json:"Id"`
		}
		err = json.NewDecoder(created.Body).Decode(&body)
		created.Body.Close()
		if err != nil || body.ID == "" {
			return TerminalSession{}, errors.New("Docker did not create the terminal.")
		}
		execID = body.ID
		payload, _ := json.Marshal(map[string]any{"Detach": false, "Tty": true})
		conn, reader, err = c.hijack(ctx, http.MethodPost, "/exec/"+execID+"/start", payload)
		if err != nil {
			return TerminalSession{}, err
		}
	} else {
		detail, err := c.Inspect(ctx, id)
		if err != nil {
			return TerminalSession{}, err
		}
		tty = detail.TTY
		var err2 error
		conn, reader, err2 = c.hijack(ctx, http.MethodPost,
			"/containers/"+id+"/attach?stream=1&stdin=1&stdout=1&stderr=1", nil)
		if err2 != nil {
			return TerminalSession{}, err2
		}
	}

	var (
		writeMu sync.Mutex
		closed  bool
		done    = make(chan struct{})
	)
	go copyTerminal(reader, tty, handlers, func() { close(done) })

	session := TerminalSession{
		Mode:      mode,
		TTY:       tty,
		CanResize: mode == TerminalExec,
		Write: func(data string) {
			writeMu.Lock()
			defer writeMu.Unlock()
			if closed {
				return
			}
			_, _ = conn.Write([]byte(data))
		},
		Resize: func(cols, rows int) error {
			if mode != TerminalExec || execID == "" {
				return nil
			}
			resp, err := c.do(ctx, http.MethodPost, "/exec/"+execID+"/resize",
				url.Values{"h": {strconv.Itoa(rows)}, "w": {strconv.Itoa(cols)}}, nil, 0)
			if err != nil {
				return err
			}
			resp.Body.Close()
			return nil
		},
		Close: func() {
			writeMu.Lock()
			defer writeMu.Unlock()
			if closed {
				return
			}
			closed = true
			conn.Close()
		},
	}
	return session, nil
}

// hijack speaks the HTTP upgrade by hand: Docker answers 101 and the socket
// becomes the raw stream.
func (c *Client) hijack(ctx context.Context, method, path string, body []byte) (net.Conn, *bufio.Reader, error) {
	transport, ok := c.http.Transport.(*http.Transport)
	if !ok {
		return nil, nil, errors.New("the Docker transport cannot be hijacked")
	}
	conn, err := transport.DialContext(ctx, "", "")
	if err != nil {
		return nil, nil, err
	}
	request := fmt.Sprintf("%s %s HTTP/1.1\r\nHost: docker\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n", method, path)
	if body != nil {
		request += "Content-Type: application/json\r\n"
	}
	request += fmt.Sprintf("Content-Length: %d\r\n\r\n", len(body))
	if _, err := conn.Write(append([]byte(request), body...)); err != nil {
		conn.Close()
		return nil, nil, err
	}
	reader := bufio.NewReader(conn)
	resp, err := http.ReadResponse(reader, nil)
	if err != nil {
		conn.Close()
		return nil, nil, err
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		raw, _ := io.ReadAll(io.LimitReader(reader, 64*1024))
		conn.Close()
		return nil, nil, APIError{Status: resp.StatusCode, Message: strings.TrimSpace(string(raw))}
	}
	return conn, reader, nil
}

// ExecInput runs one command in a container, feeding stdin and returning what
// it wrote. It is the write path for files a game image owns: the command runs
// as the container's user, so the file keeps its owner.
func (c *Client) ExecInput(ctx context.Context, id, user string, argv []string, stdin io.Reader) (string, error) {
	body := map[string]any{
		"Cmd":          argv,
		"AttachStdin":  true,
		"AttachStdout": true,
		"AttachStderr": true,
		"Tty":          false,
	}
	if user != "" {
		body["User"] = user
	}
	created, err := c.do(ctx, http.MethodPost, "/containers/"+id+"/exec", nil, body, 0)
	if err != nil {
		return "", err
	}
	var answer struct {
		ID string `json:"Id"`
	}
	err = json.NewDecoder(created.Body).Decode(&answer)
	created.Body.Close()
	if err != nil || answer.ID == "" {
		return "", errors.New("Docker did not create the command.")
	}

	payload, _ := json.Marshal(map[string]any{"Detach": false, "Tty": false})
	conn, reader, err := c.hijack(ctx, http.MethodPost, "/exec/"+answer.ID+"/start", payload)
	if err != nil {
		return "", err
	}
	defer conn.Close()
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	} else {
		_ = conn.SetDeadline(time.Now().Add(30 * time.Second))
	}

	go func() {
		if stdin != nil {
			_, _ = io.Copy(conn, stdin)
		}
		// Half-close, so the command sees the end of its input and exits.
		if closer, ok := conn.(interface{ CloseWrite() error }); ok {
			_ = closer.CloseWrite()
		}
	}()

	var output bytes.Buffer
	mux := NewChannelMux(func(channel byte, data []byte) {
		output.Write(data)
	})
	buf := make([]byte, 32*1024)
	for {
		n, readErr := reader.Read(buf)
		if n > 0 {
			mux.Push(buf[:n])
		}
		if readErr != nil {
			mux.End()
			break
		}
	}
	return output.String(), nil
}
