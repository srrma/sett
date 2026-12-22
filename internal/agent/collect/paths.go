package collect

import (
	"os"
	"path/filepath"
)

// Paths: inside the Core container, /proc and /sys are mounted from the host
// under a prefix. Reading them through this struct is what makes the dashboard
// report the machine rather than the container.
type Paths struct {
	Proc string
	Sys  string
}

func DefaultPaths() Paths {
	return Paths{
		Proc: envOr("HEARTH_HOST_PROC", "/proc"),
		Sys:  envOr("HEARTH_HOST_SYS", "/sys"),
	}
}

func (p Paths) ProcPath(parts ...string) string {
	return filepath.Join(append([]string{p.Proc}, parts...)...)
}
func (p Paths) SysPath(parts ...string) string {
	return filepath.Join(append([]string{p.Sys}, parts...)...)
}

func (p Paths) ReadProc(parts ...string) string {
	data, err := os.ReadFile(p.ProcPath(parts...))
	if err != nil {
		return ""
	}
	return string(data)
}

func (p Paths) ReadSys(parts ...string) string {
	data, err := os.ReadFile(p.SysPath(parts...))
	if err != nil {
		return ""
	}
	return string(data)
}

func envOr(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}
