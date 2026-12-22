package rpc

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/srrma/hearth/internal/wire"
)

// Handler answers one JSON-RPC method. Params is the raw request params.
type Handler func(params json.RawMessage, ctx *Context) (any, error)

type Context struct {
	RequestID any
	Ctx       context.Context
	Channels  *Mux
	Notify    func(method string, params any)
}

type DispatcherOptions struct {
	Handlers       map[string]Handler
	SendText       func(text string)
	SendBinary     func(frame []byte)
	BufferedAmount func() int
	MaxBuffered    int
	Timeout        time.Duration
	Concurrency    int
	// LongRunning methods keep a channel or stream open past the request
	// timeout.
	LongRunning    map[string]bool
	OnDrop         func()
	OnNotification func(method string, params json.RawMessage)
}

type Dispatcher struct {
	Channels *Mux
	options  DispatcherOptions
	sem      chan struct{}

	mu     sync.Mutex
	all    map[*pending]bool
	byID   map[string]*pending
	closed bool
}

type pending struct {
	dispatcher *Dispatcher
	id         any
	method     string
	params     json.RawMessage
	ctx        context.Context
	cancel     context.CancelFunc

	mu      sync.Mutex
	settled bool
	release func()
}

func (p *pending) finish(reply func()) bool {
	p.mu.Lock()
	if p.settled {
		p.mu.Unlock()
		return false
	}
	p.settled = true
	p.mu.Unlock()
	p.dispatcher.forget(p)
	if reply != nil {
		reply()
	}
	return true
}

func (p *pending) setRelease(release func()) {
	p.mu.Lock()
	p.release = release
	p.mu.Unlock()
}

func (p *pending) releaseSlot() {
	p.mu.Lock()
	release := p.release
	p.release = nil
	p.mu.Unlock()
	if release != nil {
		release()
	}
}

func NewDispatcher(options DispatcherOptions) *Dispatcher {
	if options.Timeout == 0 {
		options.Timeout = DefaultTimeout * time.Millisecond
	}
	if options.Concurrency == 0 {
		options.Concurrency = DefaultConcurrency
	}
	if options.SendText == nil {
		options.SendText = func(string) {}
	}
	if options.SendBinary == nil {
		options.SendBinary = func([]byte) {}
	}
	dispatcher := &Dispatcher{
		options: options,
		sem:     make(chan struct{}, options.Concurrency),
		all:     map[*pending]bool{},
		byID:    map[string]*pending{},
	}
	dispatcher.Channels = NewMux(options.SendBinary,
		func(frame wire.AgentChannelServerFrame) {
			encoded, _ := json.Marshal(frame)
			options.SendText(string(encoded))
		},
		options.BufferedAmount, options.MaxBuffered, options.OnDrop,
	)
	return dispatcher
}

func idKey(id any) string { return fmt.Sprintf("%T:%v", id, id) }

func (d *Dispatcher) forget(p *pending) {
	d.mu.Lock()
	delete(d.all, p)
	delete(d.byID, idKey(p.id))
	d.mu.Unlock()
}

func (d *Dispatcher) replySuccess(id any, result any) {
	encoded, _ := json.Marshal(wire.RPCSuccess{JSONRPC: wire.JSONRPCVersion, ID: id, Result: result})
	d.options.SendText(string(encoded))
}

func (d *Dispatcher) replyError(id any, code int, message string, data any) {
	body := wire.RPCErrorBody{Code: code, Message: message, Data: data}
	encoded, _ := json.Marshal(wire.RPCError{JSONRPC: wire.JSONRPCVersion, ID: id, Error: body})
	d.options.SendText(string(encoded))
}

// FailureOf maps a handler error to the documented code: a path refusal is our
// own error code, a file problem carries its own, anything else is upstream.
func FailureOf(err error) *Failure {
	var failure *Failure
	if errors.As(err, &failure) {
		return failure
	}
	var coded interface{ RPCCode() int }
	if errors.As(err, &coded) {
		return &Failure{Code: coded.RPCCode(), Message: err.Error()}
	}
	return &Failure{Code: UpstreamFailure, Message: err.Error()}
}

func (d *Dispatcher) run(p *pending) {
	select {
	case d.sem <- struct{}{}:
	case <-p.ctx.Done():
		return
	}
	p.setRelease(func() { <-d.sem })

	if !d.options.LongRunning[p.method] {
		timer := time.AfterFunc(d.options.Timeout, func() {
			p.cancel()
			if p.finish(func() {
				d.replyError(p.id, UpstreamFailure, "The agent took too long to answer.", nil)
			}) {
				p.releaseSlot()
			}
		})
		defer timer.Stop()
	}

	handler := d.options.Handlers[p.method]
	if handler == nil {
		p.finish(func() { d.replyError(p.id, MethodNotFound, "Unknown method.", nil) })
		p.releaseSlot()
		return
	}
	notify := func(method string, params any) {
		if params == nil {
			params = map[string]any{}
		}
		encoded, _ := json.Marshal(wire.RPCNotification{JSONRPC: wire.JSONRPCVersion, Method: method, Params: params})
		d.options.SendText(string(encoded))
	}
	result, err := handler(p.params, &Context{
		RequestID: p.id, Ctx: p.ctx, Channels: d.Channels, Notify: notify,
	})
	if err != nil {
		failure := FailureOf(err)
		p.finish(func() { d.replyError(p.id, failure.Code, failure.Message, failure.Data) })
	} else {
		if result == nil {
			result = nil
		}
		p.finish(func() { d.replySuccess(p.id, result) })
	}
	p.releaseSlot()
}

// HandleText takes one JSON message from the link.
func (d *Dispatcher) HandleText(data []byte) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		d.replyError(nil, ParseError, "The message was not valid JSON.", nil)
		return
	}
	if _, isChannel := fields["t"]; isChannel {
		if _, isRPC := fields["jsonrpc"]; !isRPC {
			d.Channels.HandleControl(data)
			return
		}
	}
	var method string
	_ = json.Unmarshal(fields["method"], &method)
	if method == "$/cancel" {
		var params struct {
			ID any `json:"id"`
		}
		if err := json.Unmarshal(fields["params"], &params); err == nil && params.ID != nil {
			d.cancel(params.ID)
		}
		return
	}
	_, hasID := fields["id"]
	if method != "" && !hasID {
		if d.options.OnNotification != nil {
			d.options.OnNotification(method, fields["params"])
		}
		return
	}
	var version string
	_ = json.Unmarshal(fields["jsonrpc"], &version)
	var id any
	if hasID {
		_ = json.Unmarshal(fields["id"], &id)
	}
	switch id.(type) {
	case string, float64:
	default:
		id = nil
	}
	if version != wire.JSONRPCVersion || method == "" || id == nil {
		d.replyError(id, InvalidRequest, "That was not a JSON-RPC request.", nil)
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	p := &pending{
		dispatcher: d, id: id, method: method, params: fields["params"],
		ctx: ctx, cancel: cancel,
	}
	d.mu.Lock()
	if d.closed {
		d.mu.Unlock()
		cancel()
		return
	}
	d.all[p] = true
	d.byID[idKey(id)] = p
	d.mu.Unlock()
	go d.run(p)
}

func (d *Dispatcher) cancel(id any) {
	d.mu.Lock()
	p := d.byID[idKey(id)]
	d.mu.Unlock()
	if p == nil {
		return
	}
	p.cancel()
	if p.finish(nil) {
		p.releaseSlot()
	}
}

func (d *Dispatcher) HandleBinary(frame []byte) {
	d.Channels.HandleBinary(frame)
}

func (d *Dispatcher) Close() {
	d.mu.Lock()
	d.closed = true
	pendings := make([]*pending, 0, len(d.all))
	for p := range d.all {
		pendings = append(pendings, p)
	}
	d.all = map[*pending]bool{}
	d.byID = map[string]*pending{}
	d.mu.Unlock()
	for _, p := range pendings {
		p.cancel()
		p.finish(nil)
		p.releaseSlot()
	}
	d.Channels.CloseAll()
}

func (d *Dispatcher) InFlight() int { return len(d.sem) }

// ReconnectDelay: 1 s to 60 s, with jitter so many machines do not reconnect in
// lockstep.
func ReconnectDelay(attempt int, random func() float64) time.Duration {
	if random == nil {
		random = func() float64 { return 0.5 }
	}
	if attempt > 6 {
		attempt = 6
	}
	base := time.Second << uint(attempt)
	if base > time.Minute {
		base = time.Minute
	}
	return time.Duration(float64(base) * (0.5 + random()*0.5))
}
