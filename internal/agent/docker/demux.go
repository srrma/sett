package docker

import (
	"bytes"
	"encoding/binary"
	"unicode/utf8"

	"github.com/srrma/hearth/internal/wire"
)

// Docker's log stream is framed when the container has no TTY:
// [stream (1 byte), 0, 0, 0, size (big-endian uint32), payload]. With a TTY it
// is raw bytes. Getting this wrong is the classic "8 bytes of garbage" bug, so
// the reader is one place and both the one-shot and the follow path use it.

// MaxLineChars: a line is cut at this many bytes, so output without newlines
// cannot grow without end.
const MaxLineChars = 64 * 1024

type LogDecoder struct {
	tty    bool
	onLine func(wire.AppLogLine)

	partial   [2][]byte // stdout, stderr: bytes since the last newline
	pending   []byte
	remaining uint32
	stream    int
}

func NewLogDecoder(tty bool, onLine func(wire.AppLogLine)) *LogDecoder {
	return &LogDecoder{tty: tty, onLine: onLine}
}

func (d *LogDecoder) drain(which int) {
	partial := d.partial[which]
	for {
		newline := bytes.IndexByte(partial, '\n')
		if newline < 0 {
			break
		}
		line := bytes.TrimSuffix(partial[:newline], []byte("\r"))
		if which == 1 {
			d.onLine(wire.AppLogLine{Stream: "stderr", Text: string(line)})
		} else {
			d.onLine(wire.AppLogLine{Stream: "stdout", Text: string(line)})
		}
		partial = partial[newline+1:]
	}
	// A program that prints without ever a newline (a progress bar, a stack
	// trace in one piece) is cut into lines rather than buffered for ever.
	for len(partial) > MaxLineChars {
		cut := MaxLineChars
		for cut > 0 && !utf8.RuneStart(partial[cut]) {
			cut--
		}
		if cut == 0 {
			cut = MaxLineChars
		}
		stream := "stdout"
		if which == 1 {
			stream = "stderr"
		}
		d.onLine(wire.AppLogLine{Stream: stream, Text: string(partial[:cut])})
		partial = partial[cut:]
	}
	d.partial[which] = partial
}

func (d *LogDecoder) feed(which int, data []byte) {
	d.partial[which] = append(d.partial[which], data...)
	d.drain(which)
}

func (d *LogDecoder) Push(chunk []byte) {
	if d.tty {
		d.feed(0, chunk)
		return
	}
	d.pending = append(d.pending, chunk...)
	for {
		if d.remaining == 0 {
			if len(d.pending) < 8 {
				return
			}
			d.stream = 0
			if d.pending[0] == 2 {
				d.stream = 1
			}
			d.remaining = binary.BigEndian.Uint32(d.pending[4:8])
			d.pending = d.pending[8:]
		}
		if len(d.pending) == 0 {
			return
		}
		take := int(d.remaining)
		if take > len(d.pending) {
			take = len(d.pending)
		}
		d.feed(d.stream, d.pending[:take])
		d.pending = d.pending[take:]
		d.remaining -= uint32(take)
	}
}

func (d *LogDecoder) End() {
	for which := 0; which < 2; which++ {
		if len(d.partial[which]) > 0 {
			stream := "stdout"
			if which == 1 {
				stream = "stderr"
			}
			d.onLine(wire.AppLogLine{Stream: stream, Text: string(bytes.TrimSuffix(d.partial[which], []byte("\r")))})
			d.partial[which] = nil
		}
	}
}

func DemuxDockerLog(raw []byte, tty bool) []wire.AppLogLine {
	lines := []wire.AppLogLine{}
	decoder := NewLogDecoder(tty, func(line wire.AppLogLine) { lines = append(lines, line) })
	decoder.Push(raw)
	decoder.End()
	return lines
}
