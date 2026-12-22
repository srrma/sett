// Package rpc carries JSON-RPC 2.0 methods, channel control frames and binary
// channel data over one agent socket.
package rpc

import (
	"encoding/json"
	"fmt"
	"sync"

	"github.com/srrma/hearth/internal/wire"
)

// JSON-RPC error codes Hearth uses on the agent link.
const (
	ParseError       = wire.RPCParseError
	InvalidRequest   = wire.RPCInvalidRequest
	MethodNotFound   = wire.RPCMethodNotFound
	InvalidParams    = wire.RPCInvalidParams
	UpstreamFailure  = wire.RPCUpstreamFailure
	Forbidden        = wire.RPCForbidden
	NotFound         = wire.RPCNotFound
	Conflict         = wire.RPCConflict
	InsufficientDisk = wire.RPCInsufficientDisk
)

const (
	DefaultTimeout     = 30_000
	DefaultConcurrency = 8
	DefaultMaxBuffered = 1024 * 1024
)

// Failure is an error with a JSON-RPC code and an optional data payload.
type Failure struct {
	Code    int
	Message string
	Data    any
}

func (f *Failure) Error() string { return f.Message }

func Fail(code int, message string) *Failure { return &Failure{Code: code, Message: message} }

type ChannelHandlers struct {
	OnInput  func(data []byte)
	OnResize func(cols, rows int)
	// OnEnd: the hub sent everything it has: finish the file instead of dropping it.
	OnEnd   func()
	OnClose func()
}

type channelEntry struct {
	handlers ChannelHandlers
	dropped  bool
}

// Mux assigns one channel id per open stream and routes binary frames by that
// id. A uint32 wraps; active ids are skipped, so ids never collide while in use.
type Mux struct {
	mu          sync.Mutex
	channels    map[uint32]*channelEntry
	nextID      uint32
	sendBinary  func(frame []byte)
	sendText    func(frame wire.AgentChannelServerFrame)
	buffered    func() int
	maxBuffered int
	onDrop      func()
}

func NewMux(sendBinary func([]byte), sendText func(wire.AgentChannelServerFrame), buffered func() int, maxBuffered int, onDrop func()) *Mux {
	if sendBinary == nil {
		sendBinary = func([]byte) {}
	}
	if sendText == nil {
		sendText = func(wire.AgentChannelServerFrame) {}
	}
	if buffered == nil {
		buffered = func() int { return 0 }
	}
	if maxBuffered == 0 {
		maxBuffered = DefaultMaxBuffered
	}
	return &Mux{
		channels: map[uint32]*channelEntry{}, nextID: 1,
		sendBinary: sendBinary, sendText: sendText,
		buffered: buffered, maxBuffered: maxBuffered, onDrop: onDrop,
	}
}

func (m *Mux) allocate() uint32 {
	for tries := 0; tries <= len(m.channels); tries++ {
		id := m.nextID
		if m.nextID >= 0xffffffff {
			m.nextID = 1
		} else {
			m.nextID++
		}
		if m.channels[id] == nil {
			return id
		}
	}
	panic("no channel id is free")
}

type Channel struct {
	ID       uint32
	mux      *Mux
	handlers ChannelHandlers
}

// The mux methods lock, so a channel method re-reads the live entry.
func (c *Channel) entry() *channelEntry {
	c.mux.mu.Lock()
	defer c.mux.mu.Unlock()
	return c.mux.channels[c.ID]
}

func (c *Channel) IsOpen() bool { return c.entry() != nil }

func (c *Channel) sendText(frame wire.AgentChannelServerFrame) {
	if !c.IsOpen() {
		return
	}
	c.mux.sendText(frame)
}

func (c *Channel) sendBounded(frame wire.AgentChannelServerFrame) bool {
	c.mux.mu.Lock()
	entry := c.mux.channels[c.ID]
	if entry == nil {
		c.mux.mu.Unlock()
		return false
	}
	if c.mux.buffered() > c.mux.maxBuffered {
		if !entry.dropped {
			entry.dropped = true
			if c.mux.onDrop != nil {
				c.mux.onDrop()
			}
			c.mux.mu.Unlock()
			// Backpressure drops whole frames, never fractions of one; the
			// reader sees one notice instead of a torn escape sequence.
			c.mux.sendText(wire.AgentChannelServerFrame{T: "info", Channel: c.ID, D: "Skipped output to keep up."})
			return false
		}
		c.mux.mu.Unlock()
		return false
	}
	entry.dropped = false
	c.mux.mu.Unlock()
	c.mux.sendText(frame)
	return true
}

func (c *Channel) SendData(data []byte) {
	if c.sendCheck() {
		c.mux.sendBinary(wire.EncodeStreamFrame(c.ID, data))
	}
}

func (c *Channel) sendCheck() bool {
	c.mux.mu.Lock()
	defer c.mux.mu.Unlock()
	entry := c.mux.channels[c.ID]
	if entry == nil {
		return false
	}
	if c.mux.buffered() > c.mux.maxBuffered {
		if !entry.dropped {
			entry.dropped = true
			if c.mux.onDrop != nil {
				c.mux.onDrop()
			}
			go c.mux.sendText(wire.AgentChannelServerFrame{T: "info", Channel: c.ID, D: "Skipped output to keep up."})
		}
		return false
	}
	entry.dropped = false
	return true
}

func (c *Channel) SendReady(mode string, echo bool) {
	c.sendText(wire.AgentChannelServerFrame{T: "ready", Channel: c.ID, Mode: mode, Echo: echo})
}

func (c *Channel) SendLine(stream, text string) {
	c.sendBounded(wire.AgentChannelServerFrame{T: "line", Channel: c.ID, Stream: stream, Text: text})
}

func (c *Channel) SendInfo(text string) {
	c.sendText(wire.AgentChannelServerFrame{T: "info", Channel: c.ID, D: text})
}

func (c *Channel) SendError(code, message string) {
	c.sendText(wire.AgentChannelServerFrame{T: "error", Channel: c.ID, Code: code, Message: message})
}

func (c *Channel) SendExit(code int, reason string) {
	c.sendText(wire.AgentChannelServerFrame{T: "exit", Channel: c.ID, Code: code, Reason: reason})
}

func (c *Channel) Close(code int, reason string) {
	c.mux.mu.Lock()
	entry := c.mux.channels[c.ID]
	if entry == nil {
		c.mux.mu.Unlock()
		return
	}
	delete(c.mux.channels, c.ID)
	c.mux.mu.Unlock()
	c.mux.sendText(wire.AgentChannelServerFrame{T: "exit", Channel: c.ID, Code: code, Reason: reason})
	if entry.handlers.OnClose != nil {
		entry.handlers.OnClose()
	}
}

func (m *Mux) Open(handlers ChannelHandlers) *Channel {
	m.mu.Lock()
	id := m.allocate()
	m.channels[id] = &channelEntry{handlers: handlers}
	m.mu.Unlock()
	return &Channel{ID: id, mux: m, handlers: handlers}
}

func (m *Mux) Has(id uint32) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.channels[id] != nil
}

func (m *Mux) ActiveCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.channels)
}

func (m *Mux) HandleBinary(frame []byte) {
	channelID, data, err := wire.DecodeStreamFrame(frame)
	if err != nil {
		return
	}
	m.mu.Lock()
	entry := m.channels[channelID]
	m.mu.Unlock()
	if entry == nil || entry.handlers.OnInput == nil {
		return
	}
	entry.handlers.OnInput(append([]byte(nil), data...))
}

func (m *Mux) HandleControl(raw json.RawMessage) bool {
	var frame wire.AgentChannelClientFrame
	if err := json.Unmarshal(raw, &frame); err != nil {
		return false
	}
	m.mu.Lock()
	entry := m.channels[frame.Channel]
	m.mu.Unlock()
	if entry == nil {
		return false
	}
	switch frame.T {
	case "resize":
		if frame.Cols <= 1000 && frame.Rows <= 1000 && entry.handlers.OnResize != nil {
			entry.handlers.OnResize(frame.Cols, frame.Rows)
		}
	case "in":
		if entry.handlers.OnInput != nil {
			entry.handlers.OnInput([]byte(frame.D))
		}
	case "end":
		if entry.handlers.OnEnd != nil {
			entry.handlers.OnEnd()
		}
	case "close":
		channel := &Channel{ID: frame.Channel, mux: m}
		channel.Close(0, "closed by the hub")
	}
	return true
}

func (m *Mux) CloseAll() {
	m.mu.Lock()
	ids := make([]uint32, 0, len(m.channels))
	for id := range m.channels {
		ids = append(ids, id)
	}
	m.mu.Unlock()
	for _, id := range ids {
		channel := &Channel{ID: id, mux: m}
		channel.Close(0, "connection closed")
	}
}

var _ = fmt.Sprintf
