package wire

import (
	"bytes"
	"testing"
)

func TestStreamFrameRoundTrip(t *testing.T) {
	frame := EncodeStreamFrame(42, []byte("hello"))
	channel, data, err := DecodeStreamFrame(frame)
	if err != nil {
		t.Fatal(err)
	}
	if channel != 42 || !bytes.Equal(data, []byte("hello")) {
		t.Fatalf("got channel %d data %q", channel, data)
	}
	if _, _, err := DecodeStreamFrame([]byte{1, 2}); err == nil {
		t.Fatal("a short frame was accepted")
	}
}
