package docker

import (
	"encoding/binary"
	"github.com/srrma/sett/internal/wire"
	"testing"
)

func frame(stream byte, payload string) []byte {
	out := make([]byte, 8+len(payload))
	out[0] = stream
	binary.BigEndian.PutUint32(out[4:8], uint32(len(payload)))
	copy(out[8:], payload)
	return out
}

func TestDemuxStdoutAndStderr(t *testing.T) {
	raw := append(append(frame(1, "out\n"), frame(2, "err\n")...), frame(1, "second line\n")...)
	lines := DemuxDockerLog(raw, false)
	want := []struct{ stream, text string }{
		{"stdout", "out"}, {"stderr", "err"}, {"stdout", "second line"},
	}
	if len(lines) != len(want) {
		t.Fatalf("lines = %+v", lines)
	}
	for i, w := range want {
		if lines[i].Stream != w.stream || lines[i].Text != w.text {
			t.Fatalf("line %d = %+v, want %+v", i, lines[i], w)
		}
	}
}

func TestRawStreamWhenTTY(t *testing.T) {
	lines := DemuxDockerLog([]byte("one\ntwo\n"), true)
	if len(lines) != 2 || lines[0].Text != "one" || lines[1].Text != "two" {
		t.Fatalf("lines = %+v", lines)
	}
}

func TestSplitFrameByteByByte(t *testing.T) {
	whole := append(frame(1, "hello\n"), frame(2, "oops\n")...)
	var collected []string
	decoder := NewLogDecoder(false, func(line wire.AppLogLine) {
		collected = append(collected, line.Stream+":"+line.Text)
	})
	for _, b := range whole {
		decoder.Push([]byte{b})
	}
	decoder.End()
	if len(collected) != 2 || collected[0] != "stdout:hello" || collected[1] != "stderr:oops" {
		t.Fatalf("collected = %v", collected)
	}
}

func TestUTF8CharacterSplitAcrossChunks(t *testing.T) {
	payload := "h\u00e9llo\n"
	raw := frame(1, payload)
	var collected []string
	decoder := NewLogDecoder(false, func(line wire.AppLogLine) { collected = append(collected, line.Text) })
	for _, b := range raw {
		decoder.Push([]byte{b})
	}
	decoder.End()
	if len(collected) != 1 || collected[0] != "h\u00e9llo" {
		t.Fatalf("collected = %q", collected)
	}
}

func TestMapping(t *testing.T) {
	if ParseHealth("Up 2 hours (healthy)") != "healthy" {
		t.Fatal("healthy not read")
	}
	if ParseHealth("Up 2 hours (unhealthy)") != "unhealthy" {
		t.Fatal("unhealthy not read")
	}
	if ParseHealth("Up 1 second") != "none" {
		t.Fatal("plain status is not none")
	}
	if ParseState("running") != "running" || ParseState("whatever") != "dead" {
		t.Fatal("state mapping is wrong")
	}
	if code := ParseExitCode("Exited (3) 2 minutes ago"); code == nil || *code != 3 {
		t.Fatalf("exit code = %v", code)
	}
	if ParseExitCode("Up 2 hours (healthy)") != nil {
		t.Fatal("a running container had an exit code")
	}
}

func TestPortDedupe(t *testing.T) {
	raw := rawContainer{
		ID: "c", Names: []string{"/dual"}, Image: "nginx", State: "running",
		Status: "Up 1 minute", Created: 1_765_000_000,
	}
	raw.Ports = append(raw.Ports,
		struct {
			PrivatePort int    `json:"PrivatePort"`
			PublicPort  int    `json:"PublicPort"`
			Type        string `json:"Type"`
		}{80, 18080, "tcp"},
		struct {
			PrivatePort int    `json:"PrivatePort"`
			PublicPort  int    `json:"PublicPort"`
			Type        string `json:"Type"`
		}{80, 18080, "tcp"},
	)
	summary := mapSummary(&raw)
	if len(summary.Ports) != 1 || summary.Ports[0].PrivatePort != 80 {
		t.Fatalf("ports = %+v", summary.Ports)
	}
}

func TestRedactEnv(t *testing.T) {
	cases := []struct {
		key, value string
		redacted   bool
	}{
		{"DB_PASSWORD", "hunter2", true},
		{"PUBLIC_URL", "https://home.lan", false},
		{"DATABASE_URL", "postgres://u:p@db/app", true},
		{"POSTGRES_URL", "postgres://u:secret@db/app", true},
		{"CERT", "-----BEGIN RSA PRIVATE KEY-----\nabc", true},
		{"GREETING", "hello there", false},
	}
	for _, c := range cases {
		got := RedactEnv(c.key, c.value)
		if got.Redacted != c.redacted {
			t.Fatalf("RedactEnv(%q) = %+v", c.key, got)
		}
	}
}

func TestStatsMemory(t *testing.T) {
	var v2 rawStats
	v2.MemoryStats.Usage = 1000
	v2.MemoryStats.Limit = 5000
	v2.MemoryStats.Stats = map[string]uint64{"inactive_file": 250}
	if stat := MapStats(v2, 1, 0); stat.MemUsed != 750 || stat.MemLimit == nil || *stat.MemLimit != 5000 {
		t.Fatalf("v2 stats = %+v", stat)
	}
	var v1 rawStats
	v1.MemoryStats.Usage = 1000
	v1.MemoryStats.Stats = map[string]uint64{"cache": 400}
	if stat := MapStats(v1, 1, 0); stat.MemUsed != 600 {
		t.Fatalf("v1 stats = %+v", stat)
	}
	var unlimited rawStats
	unlimited.MemoryStats.Usage = 100
	unlimited.MemoryStats.Limit = 9_223_372_036_854_771_000
	if stat := MapStats(unlimited, 1, 0); stat.MemLimit != nil {
		t.Fatalf("an unlimited container reported a limit: %v", *stat.MemLimit)
	}
}

func TestClampTail(t *testing.T) {
	zero, negative, big, small := 0, -5, 9000, 10
	cases := []struct {
		in   *int
		want int
	}{
		{nil, 200}, {&zero, 0}, {&negative, 0}, {&big, 5000}, {&small, 10},
	}
	for _, c := range cases {
		if got := clampTail(c.in); got != c.want {
			t.Fatalf("clampTail(%v) = %d, want %d", c.in, got, c.want)
		}
	}
}
