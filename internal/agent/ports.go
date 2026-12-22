package agent

import (
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"github.com/srrma/hearth/internal/wire"
)

// A listening socket in /proc/net/tcp (or tcp6/udp): the local address is hex,
// the port is the part after the colon, and state 0A is LISTEN.
func ParseProcNet(contents string, proto string) []wire.PortUse {
	ports := map[int]wire.PortUse{}
	lines := strings.Split(contents, "\n")
	if len(lines) > 0 {
		lines = lines[1:]
	}
	for _, line := range lines {
		fields := strings.Fields(line)
		if len(fields) < 4 {
			continue
		}
		local, state := fields[1], fields[3]
		if proto == "tcp" && state != "0A" {
			continue
		}
		// Unconnected UDP sockets bound to a port report state 07.
		if proto == "udp" && state != "07" && state != "0A" {
			continue
		}
		colon := strings.LastIndexByte(local, ':')
		if colon < 0 {
			continue
		}
		port, err := strconv.ParseInt(local[colon+1:], 16, 64)
		if err != nil || port < 1 || port > 65535 {
			continue
		}
		ports[int(port)] = wire.PortUse{Port: int(port), Proto: proto}
	}
	out := make([]wire.PortUse, 0, len(ports))
	for _, entry := range ports {
		out = append(out, entry)
	}
	return out
}

// ListListeningPorts reads ports bound on the host. A non-Linux host without
// procfs has none to report.
func ListListeningPorts(procRoot string) []wire.PortUse {
	if procRoot == "" {
		procRoot = "/proc"
	}
	found := map[string]wire.PortUse{}
	for _, entry := range []struct{ file, proto string }{
		{"tcp", "tcp"}, {"tcp6", "tcp"}, {"udp", "udp"}, {"udp6", "udp"},
	} {
		contents, err := os.ReadFile(filepath.Join(procRoot, "net", entry.file))
		if err != nil {
			continue
		}
		for _, use := range ParseProcNet(string(contents), entry.proto) {
			// A dual-stack socket appears in both tcp and tcp6; one entry is enough.
			found[use.Proto+":"+strconv.Itoa(use.Port)] = use
		}
	}
	out := make([]wire.PortUse, 0, len(found))
	for _, entry := range found {
		out = append(out, entry)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Port != out[j].Port {
			return out[i].Port < out[j].Port
		}
		return out[i].Proto < out[j].Proto
	})
	return out
}
