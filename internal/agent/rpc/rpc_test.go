package rpc

import (
	"encoding/json"
	"sync"
	"testing"
	"time"

	"github.com/srrma/hearth/internal/agent/fsguard"
)

type capture struct {
	mu     sync.Mutex
	frames []map[string]any
}

func (c *capture) send(text string) {
	var frame map[string]any
	_ = json.Unmarshal([]byte(text), &frame)
	c.mu.Lock()
	c.frames = append(c.frames, frame)
	c.mu.Unlock()
}

func (c *capture) snapshot() []map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]map[string]any(nil), c.frames...)
}

func waitFor(t *testing.T, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if condition() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("condition never became true")
}

func TestRefusedPathGetsItsOwnCode(t *testing.T) {
	frames := &capture{}
	dispatcher := NewDispatcher(DispatcherOptions{
		Handlers: map[string]Handler{
			"touch": func(params json.RawMessage, ctx *Context) (any, error) {
				return nil, &fsguard.ForbiddenPathError{}
			},
		},
		SendText: frames.send,
	})
	dispatcher.HandleText([]byte(`{"jsonrpc":"2.0","id":5,"method":"touch"}`))
	waitFor(t, func() bool { return len(frames.snapshot()) == 1 })
	frame := frames.snapshot()[0]
	errBody, _ := frame["error"].(map[string]any)
	if errBody["code"].(float64) != float64(Forbidden) {
		t.Fatalf("frame = %+v", frame)
	}
	dispatcher.Close()
}

func TestTimeoutFreesTheSlot(t *testing.T) {
	release := make(chan struct{})
	frames := &capture{}
	dispatcher := NewDispatcher(DispatcherOptions{
		Concurrency: 1,
		Timeout:     30 * time.Millisecond,
		Handlers: map[string]Handler{
			"slow": func(params json.RawMessage, ctx *Context) (any, error) {
				<-release
				return nil, nil
			},
			"quick": func(params json.RawMessage, ctx *Context) (any, error) {
				return "done", nil
			},
		},
		SendText: frames.send,
	})
	dispatcher.HandleText([]byte(`{"jsonrpc":"2.0","id":1,"method":"slow"}`))
	dispatcher.HandleText([]byte(`{"jsonrpc":"2.0","id":2,"method":"quick"}`))
	waitFor(t, func() bool { return len(frames.snapshot()) == 2 })
	close(release)
	got := frames.snapshot()
	byID := map[float64]map[string]any{}
	for _, frame := range got {
		byID[frame["id"].(float64)] = frame
	}
	if byID[1] == nil || byID[2] == nil {
		t.Fatalf("frames = %+v", got)
	}
	if byID[2]["result"] != "done" {
		t.Fatalf("the queued request did not run: %+v", byID[2])
	}
	errorBody, _ := byID[1]["error"].(map[string]any)
	if errorBody["code"].(float64) != float64(UpstreamFailure) {
		t.Fatalf("the slow request = %+v", byID[1])
	}
	dispatcher.Close()
}

func TestChannelCloseReleasesID(t *testing.T) {
	mux := NewMux(nil, nil, nil, 0, nil)
	channel := mux.Open(ChannelHandlers{})
	channel.Close(1011, "unavailable")
	if mux.ActiveCount() != 0 {
		t.Fatal("a closed channel still counts")
	}
}

func TestCancelStopsAHandler(t *testing.T) {
	frames := &capture{}
	stopped := make(chan struct{})
	dispatcher := NewDispatcher(DispatcherOptions{
		Handlers: map[string]Handler{
			"wait": func(params json.RawMessage, ctx *Context) (any, error) {
				<-ctx.Ctx.Done()
				close(stopped)
				return nil, ctx.Ctx.Err()
			},
		},
		SendText: frames.send,
	})
	dispatcher.HandleText([]byte(`{"jsonrpc":"2.0","id":7,"method":"wait"}`))
	waitFor(t, func() bool { return dispatcher.InFlight() == 1 })
	dispatcher.HandleText([]byte(`{"jsonrpc":"2.0","method":"$/cancel","params":{"id":7}}`))
	select {
	case <-stopped:
	case <-time.After(2 * time.Second):
		t.Fatal("the handler kept running after cancel")
	}
	dispatcher.Close()
}

func TestInvalidRequestIsAnswered(t *testing.T) {
	frames := &capture{}
	dispatcher := NewDispatcher(DispatcherOptions{SendText: frames.send})
	dispatcher.HandleText([]byte(`{"id":3,"method":"x"}`))
	waitFor(t, func() bool { return len(frames.snapshot()) == 1 })
	errBody, _ := frames.snapshot()[0]["error"].(map[string]any)
	if errBody["code"].(float64) != float64(InvalidRequest) {
		t.Fatalf("frame = %+v", frames.snapshot()[0])
	}
	dispatcher.HandleText([]byte(`not json`))
	waitFor(t, func() bool { return len(frames.snapshot()) == 2 })
	errBody, _ = frames.snapshot()[1]["error"].(map[string]any)
	if errBody["code"].(float64) != float64(ParseError) {
		t.Fatalf("frame = %+v", frames.snapshot()[1])
	}
	dispatcher.Close()
}

func TestReconnectDelayIsBounded(t *testing.T) {
	if d := ReconnectDelay(0, func() float64 { return 1 }); d != time.Second {
		t.Fatalf("attempt 0 = %v", d)
	}
	if d := ReconnectDelay(20, func() float64 { return 1 }); d != time.Minute {
		t.Fatalf("attempt 20 = %v", d)
	}
}
