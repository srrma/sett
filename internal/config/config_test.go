package config

import "testing"

func TestParseListen(t *testing.T) {
	cases := []struct {
		in      string
		bindLAN bool
		host    string
		port    int
	}{
		{":8080", true, "0.0.0.0", 8080},
		{":8080", false, "127.0.0.1", 8080},
		{"8080", true, "0.0.0.0", 8080},
		{"127.0.0.1:9000", true, "127.0.0.1", 9000},
		{"[::1]:9001", false, "::1", 9001},
	}
	for _, c := range cases {
		got, err := ParseListen(c.in, c.bindLAN)
		if err != nil {
			t.Fatalf("ParseListen(%q): %v", c.in, err)
		}
		if got.Host != c.host || got.Port != c.port {
			t.Fatalf("ParseListen(%q) = %+v, want %s:%d", c.in, got, c.host, c.port)
		}
	}
	for _, bad := range []string{"", "abc", ":0", ":-1", ":70000"} {
		if _, err := ParseListen(bad, true); err == nil {
			t.Fatalf("ParseListen(%q) accepted a bad address", bad)
		}
	}
}

func TestParseDuration(t *testing.T) {
	cases := map[string]int64{"30s": 30_000, "15m": 900_000, "2h": 7_200_000, "7d": 604_800_000}
	for in, want := range cases {
		got, err := ParseDuration(in)
		if err != nil {
			t.Fatalf("ParseDuration(%q): %v", in, err)
		}
		if got.Milliseconds() != want {
			t.Fatalf("ParseDuration(%q) = %d, want %d", in, got.Milliseconds(), want)
		}
	}
	for _, bad := range []string{"", "7", "d7", "7w", "-1d"} {
		if _, err := ParseDuration(bad); err == nil {
			t.Fatalf("ParseDuration(%q) accepted a bad value", bad)
		}
	}
}
