//go:build !linux

package collect

import (
	"context"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/srrma/hearth/internal/wire"
)

// NewCollector on a non-Linux machine is the development path: the product
// itself runs on Linux, but `go run ./cmd/hearth` on a laptop should still show
// a live dashboard. It reads the same numbers through the platform's own tools.

func NewCollector(paths Paths, warmup time.Duration) Collector {
	return &portableCollector{}
}

type portableCollector struct {
	previous *portableSnapshot
}

type portableSnapshot struct {
	ts  int64
	net NetCounters
}

func runArgs(name string, args ...string) string {
	out, err := exec.Command(name, args...).Output()
	if err != nil {
		return ""
	}
	return string(out)
}

func (c *portableCollector) Metadata(ctx context.Context) (HostMetadata, error) {
	meta := HostMetadata{
		OS:     runtime.GOOS,
		Kernel: strings.TrimSpace(runArgs("uname", "-r")),
		Arch:   runtime.GOARCH,
		Cores:  runtime.NumCPU(),
	}
	if hostname, err := os.Hostname(); err == nil {
		meta.Hostname = hostname
	}
	if product := strings.TrimSpace(runArgs("sw_vers", "-productName")); product != "" {
		meta.OS = product + " " + strings.TrimSpace(runArgs("sw_vers", "-productVersion"))
	}
	meta.CPUModel = firstNonEmpty(
		strings.TrimSpace(runArgs("sysctl", "-n", "machdep.cpu.brand_string")),
		strings.TrimSpace(runArgs("sysctl", "-n", "hw.model")),
	)
	if total, err := strconv.ParseUint(strings.TrimSpace(runArgs("sysctl", "-n", "hw.memsize")), 10, 64); err == nil {
		meta.MemTotal = total
	}
	return meta, nil
}

func (c *portableCollector) Collect(ctx context.Context) (wire.MetricSample, error) {
	ts := time.Now().UnixMilli()
	sample := wire.MetricSample{TS: ts, CPU: wire.CPUInfo{Cores: max(1, runtime.NumCPU())}}

	// CPU: top's one-shot summary line. Fine for a laptop dashboard.
	if out := runArgs("top", "-l", "1", "-n", "0"); out != "" {
		for _, line := range splitLines(out) {
			if strings.HasPrefix(line, "CPU usage:") {
				var user, sys float64
				fields := strings.Fields(strings.TrimPrefix(line, "CPU usage:"))
				for i, field := range fields {
					if i == 0 {
						user = parsePct(field)
					} else if i == 2 {
						sys = parsePct(field)
					}
				}
				sample.CPU.Pct = Round1(min(100, max(0, user+sys)))
				break
			}
		}
	}

	if load := parseDarwinLoadavg(runArgs("sysctl", "-n", "vm.loadavg")); load != nil {
		sample.CPU.Load1 = &load.Load1
		sample.CPU.Load5 = &load.Load5
		sample.CPU.Load15 = &load.Load15
	}

	if mem := darwinMemory(); mem != nil {
		sample.Mem = *mem
	}
	sample.Swap = darwinSwap()

	// Network counters since boot, so the first sample has no rate.
	interfaces := parseNetstat(runArgs("netstat", "-ibn"))
	seconds := 0.0
	if c.previous != nil {
		seconds = float64(ts-c.previous.ts) / 1000
	}
	net := NetSampleOf(previousNet(c.previous), interfaces, seconds)
	c.previous = &portableSnapshot{ts: ts, net: interfaces}
	sample.Net = wire.NetInfo{RxBps: net.RxBps, TxBps: net.TxBps}
	for _, iface := range net.Interfaces {
		sample.Net.Interfaces = append(sample.Net.Interfaces, wire.NetIface{
			Name: iface.Name, RxBps: iface.RxBps, TxBps: iface.TxBps, Up: iface.Up, Virtual: iface.Virtual,
		})
	}

	// Disk: sizes from df; read/write rates stay zero. shortcut: no per-disk
	// byte counters on the development path, add iostat parsing if the laptop
	// dashboard ever needs them.
	for _, line := range splitLines(runArgs("df", "-kP")) {
		fields := strings.Fields(line)
		if len(fields) < 6 {
			continue
		}
		mount := fields[len(fields)-1]
		blocks, err1 := strconv.ParseUint(fields[1], 10, 64)
		used, err2 := strconv.ParseUint(fields[2], 10, 64)
		if err1 != nil || err2 != nil {
			continue
		}
		size := blocks * 1024
		if !ShouldReportMount(mount, "local", size) {
			continue
		}
		sample.Disk = append(sample.Disk, wire.DiskInfo{
			Mount: mount, FS: fields[0], Total: size, Used: used * 1024,
			Pct: Percentage(float64(used), float64(blocks)),
		})
	}
	SortDisk(sample.Disk)

	if boot := darwinBootTime(runArgs("sysctl", "-n", "kern.boottime")); boot > 0 {
		sample.UptimeSec = uint64(max(0, time.Now().Unix()-boot))
	}

	if sample.Swap == nil {
		sample.Unavailable = append(sample.Unavailable, "swap")
	}
	sample.Unavailable = append(sample.Unavailable, "tempC")
	if len(sample.Disk) == 0 {
		sample.Unavailable = append(sample.Unavailable, "disk")
	}
	return sample, nil
}

func previousNet(previous *portableSnapshot) NetCounters {
	if previous == nil {
		return nil
	}
	return previous.net
}

func parsePct(field string) float64 {
	value, err := strconv.ParseFloat(strings.TrimSuffix(field, "%"), 64)
	if err != nil {
		return 0
	}
	return value
}

func parseDarwinLoadavg(out string) *LoadAverage {
	fields := strings.FieldsFunc(out, func(r rune) bool { return r == '{' || r == '}' || r == ' ' })
	values := []float64{}
	for _, field := range fields {
		if value, err := strconv.ParseFloat(field, 64); err == nil {
			values = append(values, value)
		}
	}
	if len(values) < 3 {
		return nil
	}
	return &LoadAverage{Load1: values[0], Load5: values[1], Load15: values[2]}
}

func darwinMemory() *wire.MemInfo {
	total, err := strconv.ParseUint(strings.TrimSpace(runArgs("sysctl", "-n", "hw.memsize")), 10, 64)
	if err != nil || total == 0 {
		return nil
	}
	out := runArgs("vm_stat")
	pageSize := uint64(4096)
	free, inactive := uint64(0), uint64(0)
	for _, line := range splitLines(out) {
		if strings.Contains(line, "page size of") {
			if size := between(line, "page size of ", " bytes"); size != "" {
				if value, err := strconv.ParseUint(strings.TrimSpace(size), 10, 64); err == nil {
					pageSize = value
				}
			}
			continue
		}
		if strings.HasPrefix(line, "Pages free:") {
			free = pagesValue(line) * pageSize
		}
		if strings.HasPrefix(line, "Pages inactive:") {
			inactive = pagesValue(line) * pageSize
		}
	}
	available := min(total, free+inactive)
	used := total - available
	cached := inactive
	return &wire.MemInfo{
		Used: used, Total: total, Available: available, Cached: &cached,
		Pct: Percentage(float64(used), float64(total)),
	}
}

func pagesValue(line string) uint64 {
	_, rest, _ := strings.Cut(line, ":")
	rest = strings.TrimSuffix(strings.TrimSpace(rest), ".")
	value, err := strconv.ParseUint(rest, 10, 64)
	if err != nil {
		return 0
	}
	return value
}

func darwinSwap() *wire.SwapInfo {
	out := strings.TrimSpace(runArgs("sysctl", "-n", "vm.swapusage"))
	if out == "" {
		return nil
	}
	var total, used uint64
	for _, part := range strings.Split(out, "  ") {
		key, value, ok := strings.Cut(strings.TrimSpace(part), " = ")
		if !ok {
			continue
		}
		megabytes, err := strconv.ParseFloat(strings.TrimSuffix(value, "M"), 64)
		if err != nil {
			continue
		}
		bytes := uint64(megabytes * 1024 * 1024)
		switch key {
		case "total":
			total = bytes
		case "used":
			used = bytes
		}
	}
	if total == 0 {
		return nil
	}
	pct := Percentage(float64(used), float64(total))
	return &wire.SwapInfo{Used: used, Total: total, Pct: &pct}
}

func darwinBootTime(out string) int64 {
	fields := strings.FieldsFunc(out, func(r rune) bool { return r == '{' || r == '}' || r == ',' || r == ' ' })
	for i, field := range fields {
		if field == "sec" && i+2 < len(fields) && fields[i+1] == "=" {
			if value, err := strconv.ParseInt(fields[i+2], 10, 64); err == nil {
				return value
			}
		}
	}
	return 0
}

func parseNetstat(out string) NetCounters {
	counters := NetCounters{}
	for _, line := range splitLines(out) {
		fields := strings.Fields(line)
		if len(fields) < 10 || fields[0] == "Name" {
			continue
		}
		// One row per interface per address family; the <Link#N> row carries
		// the byte counters without counting them twice.
		if !strings.HasPrefix(fields[3], "<Link#") {
			continue
		}
		rx, err1 := strconv.ParseUint(fields[6], 10, 64)
		tx, err2 := strconv.ParseUint(fields[9], 10, 64)
		if err1 != nil || err2 != nil {
			continue
		}
		counters[fields[0]] = IOCounters{Read: rx, Write: tx}
	}
	return counters
}

func between(value, start, end string) string {
	_, rest, ok := strings.Cut(value, start)
	if !ok {
		return ""
	}
	before, _, ok := strings.Cut(rest, end)
	if !ok {
		return ""
	}
	return before
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}
