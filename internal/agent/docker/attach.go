package docker

import (
	"encoding/binary"
	"io"
	"sync"
)

const maxChannelFrame = 16 * 1024 * 1024

// ChannelMux splits Docker's non-TTY attach stream, framed like logs:
// [stream, 0, 0, 0, big-endian size, payload]. Frames arrive split across
// chunks, so the remainder is kept until the next one. Emits raw payload bytes
// on channels 1/2.
type ChannelMux struct {
	mu      sync.Mutex
	onData  func(channel byte, data []byte)
	pending []byte
}

func NewChannelMux(onData func(channel byte, data []byte)) *ChannelMux {
	return &ChannelMux{onData: onData}
}

func (m *ChannelMux) Push(chunk []byte) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.pending = append(m.pending, chunk...)
	for {
		if len(m.pending) < 8 {
			return
		}
		stream := m.pending[0]
		size := binary.BigEndian.Uint32(m.pending[4:8])
		if size > maxChannelFrame {
			// A malformed header must not make us wait for gigabytes.
			m.pending = nil
			return
		}
		if len(m.pending) < 8+int(size) {
			return
		}
		payload := append([]byte(nil), m.pending[8:8+int(size)]...)
		m.pending = m.pending[8+int(size):]
		if len(payload) == 0 {
			continue
		}
		channel := byte(1)
		if stream == 2 {
			channel = 2
		}
		m.onData(channel, payload)
	}
}

func (m *ChannelMux) End() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.pending = nil
}

// SanitizeAttachInput: Ctrl-C in an attached console reaches the server
// process itself. Drop it unless the user confirmed they meant to stop the
// server.
func SanitizeAttachInput(data string, confirmed bool) (string, bool) {
	if confirmed || !containsCtrlC(data) {
		return data, false
	}
	out := make([]rune, 0, len(data))
	for _, r := range data {
		if r == '\u0003' {
			continue
		}
		out = append(out, r)
	}
	return string(out), true
}

func containsCtrlC(data string) bool {
	for _, r := range data {
		if r == '\u0003' {
			return true
		}
	}
	return false
}

type TerminalMode string

const (
	TerminalExec   TerminalMode = "exec"
	TerminalAttach TerminalMode = "attach"
)

type TerminalHandlers struct {
	OnData  func(channel byte, data []byte)
	OnEnd   func(code int, reason string)
	OnError func(err error)
}

type TerminalSession struct {
	Mode      TerminalMode
	TTY       bool
	CanResize bool
	Write     func(data string)
	Resize    func(cols, rows int) error
	Close     func()
}

// copyTerminal reads a hijacked connection into the handlers until it ends.
func copyTerminal(reader io.Reader, tty bool, handlers TerminalHandlers, done func()) {
	defer done()
	var mux *ChannelMux
	if !tty {
		mux = NewChannelMux(handlers.OnData)
	}
	buf := make([]byte, 32*1024)
	for {
		n, err := reader.Read(buf)
		if n > 0 {
			if mux != nil {
				mux.Push(buf[:n])
			} else {
				handlers.OnData(1, append([]byte(nil), buf[:n]...))
			}
		}
		if err != nil {
			if mux != nil {
				mux.End()
			}
			if err != io.EOF && handlers.OnError != nil {
				handlers.OnError(err)
				return
			}
			if handlers.OnEnd != nil {
				handlers.OnEnd(0, "closed")
			}
			return
		}
	}
}
