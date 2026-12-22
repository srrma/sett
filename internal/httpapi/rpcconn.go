package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/srrma/hearth/internal/wire"
)

// rpcConn is the hub's end of the agent link: JSON-RPC requests with
// correlated replies, notifications, and multiplexed binary channels.
type rpcConn struct {
	conn    *websocket.Conn
	ctx     context.Context
	cancel  context.CancelFunc
	writeMu sync.Mutex

	mu            sync.Mutex
	open          bool
	nextID        int64
	pending       map[int64]chan rpcReply
	notifications map[string][]func(json.RawMessage)
	channels      map[uint32]*remoteChannel
	orphanFrames  map[uint32][]wire.AgentChannelServerFrame
	orphanBytes   map[uint32][][]byte
	orphanedBytes int
	retired       map[uint32]bool
	onClose       func()
}

type rpcReply struct {
	result json.RawMessage
	err    error
}

type rpcRemoteError struct {
	Code    int
	Message string
	Data    any
}

func (e *rpcRemoteError) Error() string { return e.Message }

type remoteChannelHandlers struct {
	OnData  func(data []byte)
	OnFrame func(frame wire.AgentChannelServerFrame)
	OnClose func(code int, reason string)
}

type remoteChannel struct {
	conn     *rpcConn
	id       uint32
	handlers remoteChannelHandlers
}

func newRPCConn(conn *websocket.Conn, ctx context.Context, onClose func()) *rpcConn {
	childCtx, cancel := context.WithCancel(ctx)
	return &rpcConn{
		conn: conn, ctx: childCtx, cancel: cancel, open: true,
		pending: map[int64]chan rpcReply{}, notifications: map[string][]func(json.RawMessage){},
		channels: map[uint32]*remoteChannel{}, orphanFrames: map[uint32][]wire.AgentChannelServerFrame{},
		orphanBytes: map[uint32][][]byte{}, retired: map[uint32]bool{}, onClose: onClose,
	}
}

func (c *rpcConn) sendText(text string) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	ctx, cancel := context.WithTimeout(c.ctx, 15*time.Second)
	defer cancel()
	return c.conn.Write(ctx, websocket.MessageText, []byte(text))
}

func (c *rpcConn) sendBinary(frame []byte) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	ctx, cancel := context.WithTimeout(c.ctx, 15*time.Second)
	defer cancel()
	return c.conn.Write(ctx, websocket.MessageBinary, frame)
}

func (c *rpcConn) isOpen() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.open
}

// call sends one request and waits for its reply. A normal request that does
// not finish in time is cancelled on the agent and fails here.
func (c *rpcConn) call(ctx context.Context, method string, params any, timeout time.Duration, longRunning bool) (json.RawMessage, error) {
	if !c.isOpen() {
		return nil, errors.New("That machine is not connected right now.")
	}
	c.mu.Lock()
	c.nextID++
	id := c.nextID
	reply := make(chan rpcReply, 1)
	c.pending[id] = reply
	c.mu.Unlock()

	message := map[string]any{"jsonrpc": "2.0", "id": id, "method": method}
	if params != nil {
		message["params"] = params
	}
	encoded, err := json.Marshal(message)
	if err != nil {
		c.mu.Lock()
		delete(c.pending, id)
		c.mu.Unlock()
		return nil, err
	}
	if err := c.sendText(string(encoded)); err != nil {
		c.mu.Lock()
		delete(c.pending, id)
		c.mu.Unlock()
		return nil, err
	}

	if timeout == 0 || longRunning {
		select {
		case answer := <-reply:
			return answer.result, answer.err
		case <-ctx.Done():
			c.cancelRequest(id)
			return nil, ctx.Err()
		case <-c.ctx.Done():
			return nil, errors.New("That machine is not connected right now.")
		}
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case answer := <-reply:
		return answer.result, answer.err
	case <-ctx.Done():
		c.cancelRequest(id)
		return nil, ctx.Err()
	case <-timer.C:
		c.mu.Lock()
		_, waiting := c.pending[id]
		delete(c.pending, id)
		c.mu.Unlock()
		if waiting {
			_ = c.sendText(fmt.Sprintf(`{"jsonrpc":"2.0","method":"$/cancel","params":{"id":%d}}`, id))
		}
		return nil, &rpcRemoteError{Code: wire.RPCUpstreamFailure, Message: "The machine took too long to answer."}
	case <-c.ctx.Done():
		return nil, errors.New("That machine is not connected right now.")
	}
}

func (c *rpcConn) cancelRequest(id int64) {
	c.mu.Lock()
	delete(c.pending, id)
	c.mu.Unlock()
	_ = c.sendText(fmt.Sprintf(`{"jsonrpc":"2.0","method":"$/cancel","params":{"id":%d}}`, id))
}

func (c *rpcConn) onNotification(method string, handler func(json.RawMessage)) func() {
	c.mu.Lock()
	c.notifications[method] = append(c.notifications[method], handler)
	c.mu.Unlock()
	return func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		list := c.notifications[method]
		for i, entry := range list {
			if &entry == &handler {
				c.notifications[method] = append(list[:i], list[i+1:]...)
				return
			}
		}
	}
}

func (c *rpcConn) retire(channelID uint32) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.channels, channelID)
	c.retired[channelID] = true
	delete(c.orphanFrames, channelID)
	for _, chunk := range c.orphanBytes[channelID] {
		c.orphanedBytes -= len(chunk)
	}
	delete(c.orphanBytes, channelID)
	if len(c.retired) > 256 {
		for id := range c.retired {
			delete(c.retired, id)
			break
		}
	}
}

const maxOrphanChannels = 32
const maxOrphanBytes = 1024 * 1024

func (c *rpcConn) dispatchChannelFrame(channelID uint32, frame wire.AgentChannelServerFrame) {
	c.mu.Lock()
	channel := c.channels[channelID]
	retired := c.retired[channelID]
	var buffered []wire.AgentChannelServerFrame
	if channel == nil && !retired {
		list := c.orphanFrames[channelID]
		if list == nil && len(c.orphanFrames) >= maxOrphanChannels {
			c.mu.Unlock()
			return
		}
		if len(list) < 500 {
			list = append(list, frame)
		}
		c.orphanFrames[channelID] = list
		buffered = list
	}
	c.mu.Unlock()
	if channel == nil {
		_ = buffered
		return
	}
	if channel.handlers.OnFrame != nil {
		channel.handlers.OnFrame(frame)
	}
	if frame.T == "error" && channel.handlers.OnClose != nil {
		code, _ := frame.Code.(float64)
		channel.handlers.OnClose(1011, fmt.Sprint(frame.Code))
		_ = code
	}
	if frame.T == "exit" {
		code := 0
		if value, ok := frame.Code.(float64); ok {
			code = int(value)
		}
		c.retire(channelID)
		if channel.handlers.OnClose != nil {
			channel.handlers.OnClose(code, frame.Reason)
		}
	}
}

func (c *rpcConn) dispatchChannelBytes(channelID uint32, data []byte) {
	c.mu.Lock()
	channel := c.channels[channelID]
	retired := c.retired[channelID]
	if channel == nil && !retired {
		list := c.orphanBytes[channelID]
		if list == nil && len(c.orphanBytes) >= maxOrphanChannels {
			c.mu.Unlock()
			return
		}
		if c.orphanedBytes+len(data) <= maxOrphanBytes && len(list) < 500 {
			c.orphanBytes[channelID] = append(list, data)
			c.orphanedBytes += len(data)
		}
	}
	c.mu.Unlock()
	if channel != nil && channel.handlers.OnData != nil {
		channel.handlers.OnData(data)
	}
}

func (c *rpcConn) registerChannel(id uint32, channel *remoteChannel) {
	c.mu.Lock()
	channel.id = id
	delete(c.retired, id)
	c.channels[id] = channel
	frames := c.orphanFrames[id]
	delete(c.orphanFrames, id)
	bytes := c.orphanBytes[id]
	for _, chunk := range bytes {
		c.orphanedBytes -= len(chunk)
	}
	delete(c.orphanBytes, id)
	c.mu.Unlock()
	for _, frame := range frames {
		c.dispatchChannelFrame(id, frame)
	}
	for _, chunk := range bytes {
		c.dispatchChannelBytes(id, chunk)
	}
}

// openChannel is a request like any other: a machine that never answers must
// not hold the page's "Connecting..." forever. The stream itself, once open,
// has no timeout.
func (c *rpcConn) openChannel(ctx context.Context, method string, params any, handlers remoteChannelHandlers) (*remoteChannel, error) {
	raw, err := c.call(ctx, method, params, 30*time.Second, false)
	if err != nil {
		return nil, err
	}
	var result struct {
		Channel *uint32 `json:"channel"`
	}
	if err := json.Unmarshal(raw, &result); err != nil || result.Channel == nil {
		return nil, &rpcRemoteError{Code: wire.RPCInvalidRequest, Message: "The machine did not open a stream."}
	}
	if !c.isOpen() {
		return nil, errors.New("That machine is not connected right now.")
	}
	channel := &remoteChannel{conn: c, handlers: handlers}
	c.registerChannel(*result.Channel, channel)
	return channel, nil
}

func (ch *remoteChannel) sendInput(data []byte) {
	if !ch.conn.isOpen() {
		return
	}
	_ = ch.conn.sendBinary(wire.EncodeStreamFrame(ch.id, data))
}

func (ch *remoteChannel) end() {
	if !ch.conn.isOpen() {
		return
	}
	_ = ch.conn.sendText(fmt.Sprintf(`{"t":"end","channel":%d}`, ch.id))
}

func (ch *remoteChannel) resize(cols, rows int) {
	if !ch.conn.isOpen() {
		return
	}
	_ = ch.conn.sendText(fmt.Sprintf(`{"t":"resize","channel":%d,"cols":%d,"rows":%d}`, ch.id, cols, rows))
}

func (ch *remoteChannel) close() {
	if ch.handlers.OnClose != nil {
		ch.handlers.OnClose(0, "closed")
	}
	if ch.conn.isOpen() {
		_ = ch.conn.sendText(fmt.Sprintf(`{"t":"close","channel":%d}`, ch.id))
	}
	ch.conn.retire(ch.id)
}

func (c *rpcConn) handleMessage(kind websocket.MessageType, data []byte) {
	if kind == websocket.MessageBinary {
		channelID, payload, err := wire.DecodeStreamFrame(data)
		if err != nil {
			return
		}
		c.dispatchChannelBytes(channelID, payload)
		return
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		return
	}
	if _, isFrame := fields["t"]; isFrame {
		if _, isRPC := fields["jsonrpc"]; !isRPC {
			var frame wire.AgentChannelServerFrame
			if json.Unmarshal(data, &frame) == nil {
				c.dispatchChannelFrame(frame.Channel, frame)
			}
			return
		}
	}
	if _, isNotification := fields["method"]; isNotification {
		var method string
		_ = json.Unmarshal(fields["method"], &method)
		c.mu.Lock()
		handlers := append([]func(json.RawMessage){}, c.notifications[method]...)
		c.mu.Unlock()
		for _, handler := range handlers {
			handler(fields["params"])
		}
		return
	}
	var id int64
	if err := json.Unmarshal(fields["id"], &id); err != nil {
		return
	}
	c.mu.Lock()
	reply := c.pending[id]
	delete(c.pending, id)
	c.mu.Unlock()
	if reply == nil {
		return
	}
	if raw, ok := fields["error"]; ok {
		var body wire.RPCErrorBody
		_ = json.Unmarshal(raw, &body)
		reply <- rpcReply{err: &rpcRemoteError{Code: body.Code, Message: body.Message, Data: body.Data}}
		return
	}
	reply <- rpcReply{result: fields["result"]}
}

func (c *rpcConn) close(reason string) {
	c.mu.Lock()
	if !c.open {
		c.mu.Unlock()
		return
	}
	c.open = false
	pendings := make([]chan rpcReply, 0, len(c.pending))
	for _, reply := range c.pending {
		pendings = append(pendings, reply)
	}
	c.pending = map[int64]chan rpcReply{}
	channels := make([]*remoteChannel, 0, len(c.channels))
	for _, channel := range c.channels {
		channels = append(channels, channel)
	}
	c.channels = map[uint32]*remoteChannel{}
	c.orphanFrames = map[uint32][]wire.AgentChannelServerFrame{}
	c.orphanBytes = map[uint32][][]byte{}
	c.orphanedBytes = 0
	c.retired = map[uint32]bool{}
	c.mu.Unlock()

	for _, reply := range pendings {
		select {
		case reply <- rpcReply{err: errors.New(reason)}:
		default:
		}
	}
	for _, channel := range channels {
		if channel.handlers.OnClose != nil {
			channel.handlers.OnClose(1011, "connection-closed")
		}
	}
	c.cancel()
	if c.onClose != nil {
		c.onClose()
	}
}
