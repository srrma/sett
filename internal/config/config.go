// Package config loads every setting from the environment with a working
// default, so a fresh install needs no file edit.
package config

import (
	"fmt"
	"net"
	"os"
	"strconv"
	"strings"
	"time"
)

type Config struct {
	DataDir         string
	StacksDir       string
	Listen          string
	DockerSocket    string
	HostProc        string
	HostSys         string
	BindLAN         bool
	TrustProxy      bool
	UpdateCheck     bool
	RetentionRaw    time.Duration
	RetentionRollup time.Duration
	WebRoot         string
}

// Load reads the environment. Empty values are treated as absent, so a line
// like HEARTH_LISTEN= in an env file cannot stop Hearth from starting.
func Load() (Config, error) {
	cfg := Config{
		DataDir:      text(os.Getenv("HEARTH_DATA_DIR"), "/var/lib/hearth"),
		StacksDir:    text(os.Getenv("HEARTH_STACKS_DIR"), "/opt/hearth/stacks"),
		Listen:       text(os.Getenv("HEARTH_LISTEN"), ":8080"),
		DockerSocket: text(os.Getenv("HEARTH_DOCKER_SOCKET"), "/var/run/docker.sock"),
		HostProc:     optionalText(os.Getenv("HEARTH_HOST_PROC")),
		HostSys:      optionalText(os.Getenv("HEARTH_HOST_SYS")),
		BindLAN:      boolean(os.Getenv("HEARTH_BIND_LAN"), true),
		TrustProxy:   boolean(os.Getenv("HEARTH_TRUST_PROXY"), false),
		UpdateCheck:  boolean(os.Getenv("HEARTH_UPDATE_CHECK"), false),
		WebRoot:      optionalText(os.Getenv("HEARTH_WEB_ROOT")),
	}

	var err error
	cfg.RetentionRaw, err = ParseDuration(text(os.Getenv("HEARTH_RETENTION_RAW"), "7d"))
	if err != nil {
		return Config{}, err
	}
	cfg.RetentionRollup, err = ParseDuration(text(os.Getenv("HEARTH_RETENTION_ROLLUP"), "90d"))
	if err != nil {
		return Config{}, err
	}
	return cfg, nil
}

type ListenAddress struct {
	Host string
	Port int
}

// ParseListen reads `:8080`, `8080`, `127.0.0.1:9000` or `[::1]:9000`.
func ParseListen(listen string, bindLAN bool) (ListenAddress, error) {
	trimmed := strings.TrimSpace(listen)

	if strings.HasPrefix(trimmed, "[") {
		if host, port, err := net.SplitHostPort(trimmed); err == nil {
			if p, err := strconv.Atoi(port); err == nil && p > 0 && p <= 65535 {
				return ListenAddress{Host: host, Port: p}, nil
			}
		}
	}

	hostPart, portPart := "", trimmed
	if i := strings.LastIndex(trimmed, ":"); i >= 0 {
		hostPart, portPart = trimmed[:i], trimmed[i+1:]
	}
	port, err := strconv.Atoi(strings.TrimSpace(portPart))
	if err != nil || port <= 0 || port > 65535 {
		return ListenAddress{}, fmt.Errorf("Hearth cannot use %q as a listen address. Use a port such as \":8080\".", listen)
	}

	host := strings.TrimSpace(hostPart)
	if host == "" {
		if bindLAN {
			host = "0.0.0.0"
		} else {
			host = "127.0.0.1"
		}
	}
	return ListenAddress{Host: host, Port: port}, nil
}

// ParseDuration reads `30s`, `15m`, `7d`.
func ParseDuration(value string) (time.Duration, error) {
	trimmed := strings.TrimSpace(value)
	if len(trimmed) < 2 {
		return 0, badDuration(value)
	}
	unit := trimmed[len(trimmed)-1]
	amount, err := strconv.Atoi(trimmed[:len(trimmed)-1])
	if err != nil || amount < 0 {
		return 0, badDuration(value)
	}
	switch unit {
	case 's':
		return time.Duration(amount) * time.Second, nil
	case 'm':
		return time.Duration(amount) * time.Minute, nil
	case 'h':
		return time.Duration(amount) * time.Hour, nil
	case 'd':
		return time.Duration(amount) * 24 * time.Hour, nil
	}
	return 0, badDuration(value)
}

func badDuration(value string) error {
	return fmt.Errorf("Hearth cannot read %q as a duration. Use a value such as \"7d\".", value)
}

func boolean(value string, fallback bool) bool {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "true", "1", "yes", "on":
		return true
	case "false", "0", "no", "off":
		return false
	}
	return fallback
}

func text(value, fallback string) string {
	if trimmed := strings.TrimSpace(value); trimmed != "" {
		return trimmed
	}
	return fallback
}

func optionalText(value string) string {
	return strings.TrimSpace(value)
}
