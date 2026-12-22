package wire

import (
	"encoding/binary"
	"errors"
)

// Terminal, log and game-console panes. Control messages are JSON text
// frames; output is a binary frame whose first four bytes are a little-endian
// channel id, so several streams can share one socket.

const StreamChannelIDBytes = 4

type StreamClientFrame struct {
	T       string `json:"t"` // resize, in, command, close
	Cols    int    `json:"cols,omitempty"`
	Rows    int    `json:"rows,omitempty"`
	D       string `json:"d,omitempty"`
	Confirm bool   `json:"confirm,omitempty"`
}

type StreamServerFrame struct {
	T       string `json:"t"` // ready, out, info, error, exit, pong
	Channel int    `json:"channel,omitempty"`
	Mode    string `json:"mode,omitempty"`
	Echo    bool   `json:"echo,omitempty"`
	D       string `json:"d,omitempty"`
	// Code is a string on an error frame and a number on an exit frame.
	Code    any    `json:"code,omitempty"`
	Message string `json:"message,omitempty"`
	Reason  string `json:"reason,omitempty"`
}

// EncodeStreamFrame prefixes data with the channel id.
func EncodeStreamFrame(channelID uint32, data []byte) []byte {
	frame := make([]byte, StreamChannelIDBytes+len(data))
	binary.LittleEndian.PutUint32(frame, channelID)
	copy(frame[StreamChannelIDBytes:], data)
	return frame
}

var ErrShortStreamFrame = errors.New("stream frame is shorter than its channel header")

// DecodeStreamFrame splits a binary frame into channel id and data.
func DecodeStreamFrame(frame []byte) (uint32, []byte, error) {
	if len(frame) < StreamChannelIDBytes {
		return 0, nil, ErrShortStreamFrame
	}
	return binary.LittleEndian.Uint32(frame), frame[StreamChannelIDBytes:], nil
}
