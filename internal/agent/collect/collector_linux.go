//go:build linux

package collect

import (
	"context"
	"os"
	"runtime"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sys/unix"

	"github.com/srrma/hearth/internal/wire"
)

func NewCollector(paths Paths, warmup time.Duration) Collector {
	return &linuxCollector{paths: paths, warmup: warmup}
}

type linuxSnapshot struct {
	ts   int64
	cpu  *CPUSnapshot
	net  NetCounters
	disk DiskCounters
}

type linuxCollector struct {
	paths    Paths
	warmup   time.Duration
	previous *linuxSnapshot
}

func (c *linuxCollector) read() linuxSnapshot {
	return linuxSnapshot{
		ts:   time.Now().UnixMilli(),
		cpu:  ParseProcStat(c.paths.ReadProc("stat")),
		net:  ParseNetDev(c.paths.ReadProc("net", "dev")),
		disk: ParseDiskstats(c.paths.ReadProc("diskstats")),
	}
}

func (c *linuxCollector) Metadata(ctx context.Context) (HostMetadata, error) {
	meta := HostMetadata{
		OS:     readOSRelease(),
		Kernel: kernelRelease(),
		Arch:   runtime.GOARCH,
		Cores:  runtime.NumCPU(),
	}
	if hostname, err := os.Hostname(); err == nil {
		meta.Hostname = hostname
	}
	for _, line := range splitLines(c.paths.ReadProc("cpuinfo")) {
		if strings.HasPrefix(line, "model name") {
			if _, rest, ok := cutField(line); ok {
				meta.CPUModel = strings.TrimSpace(strings.TrimPrefix(rest, ":"))
				break
			}
		}
	}
	mem := ParseMeminfo(c.paths.ReadProc("meminfo"))
	meta.MemTotal = mem.Total
	if meta.Cores < 1 {
		meta.Cores = 1
	}
	return meta, nil
}

func (c *linuxCollector) Collect(ctx context.Context) (wire.MetricSample, error) {
	previous := c.previous
	if previous == nil {
		first := c.read()
		previous = &first
		if c.warmup > 0 {
			select {
			case <-time.After(c.warmup):
			case <-ctx.Done():
				return wire.MetricSample{}, ctx.Err()
			}
		}
	}
	current := c.read()
	c.previous = &current

	seconds := float64(current.ts-previous.ts) / 1000
	if seconds < 0 {
		seconds = 0
	}

	sample := wire.MetricSample{TS: current.ts}

	if previous.cpu != nil && current.cpu != nil {
		pct, perCore := CPUUsage(*previous.cpu, *current.cpu)
		sample.CPU.Pct = pct
		sample.CPU.PerCore = perCore
		sample.CPU.Cores = len(current.cpu.Cores)
	}
	if sample.CPU.Cores < 1 {
		sample.CPU.Cores = 1
	}

	net := NetSampleOf(previous.net, current.net, seconds)
	for i := range net.Interfaces {
		state := strings.TrimSpace(c.paths.ReadSys("class", "net", net.Interfaces[i].Name, "operstate"))
		if state != "" {
			net.Interfaces[i].Up = state == "up"
		}
	}
	sample.Net = wire.NetInfo{RxBps: net.RxBps, TxBps: net.TxBps, Interfaces: []wire.NetIface{}}
	for _, iface := range net.Interfaces {
		sample.Net.Interfaces = append(sample.Net.Interfaces, wire.NetIface{
			Name: iface.Name, RxBps: iface.RxBps, TxBps: iface.TxBps, Up: iface.Up, Virtual: iface.Virtual,
		})
	}

	rates := DiskRate(previous.disk, current.disk, seconds)

	memInfo := ParseMeminfo(c.paths.ReadProc("meminfo"))
	sample.Mem = BuildMem(memInfo)
	sample.Swap = BuildSwap(memInfo)

	if load := ParseLoadavg(c.paths.ReadProc("loadavg")); load != nil {
		sample.CPU.Load1 = &load.Load1
		sample.CPU.Load5 = &load.Load5
		sample.CPU.Load15 = &load.Load15
	} else {
		sample.Unavailable = append(sample.Unavailable, "load")
	}

	if uptime, ok := ParseUptime(c.paths.ReadProc("uptime")); ok {
		sample.UptimeSec = uptime
	}

	mounts := map[string]Mount{}
	for _, entry := range ParseMounts(c.paths.ReadProc("mounts")) {
		mounts[entry.Mount] = entry
	}
	mountDevices := ParseMountInfo(c.paths.ReadProc("self", "mountinfo"))

	for mount, entry := range mounts {
		var stat unix.Statfs_t
		if err := unix.Statfs(mount, &stat); err != nil {
			continue
		}
		size := stat.Blocks * uint64(stat.Bsize)
		if !ShouldReportMount(mount, entry.FSType, size) {
			continue
		}
		used := (stat.Blocks - stat.Bfree) * uint64(stat.Bsize)
		whole := wholeDiskForMount(mount, mounts, mountDevices, c.paths)
		rate := rates[whole]
		sample.Disk = append(sample.Disk, wire.DiskInfo{
			Mount:    mount,
			FS:       entry.FSType,
			Total:    size,
			Used:     used,
			Pct:      Percentage(float64(used), float64(size)),
			ReadBps:  rate.Read,
			WriteBps: rate.Write,
		})
	}
	SortDisk(sample.Disk)

	sample.TempC = readThermalZones(c.paths)
	if sample.TempC == nil {
		sample.Unavailable = append(sample.Unavailable, "tempC")
	}
	if sample.Swap == nil {
		sample.Unavailable = append(sample.Unavailable, "swap")
	}
	if len(sample.Disk) == 0 {
		sample.Unavailable = append(sample.Unavailable, "disk")
	}

	return sample, nil
}

// wholeDiskForMount: mountinfo's major:minor is the reliable path for LVM and
// device-mapper volumes; the mounted device name is the fallback, and network
// or FUSE mounts have neither.
func wholeDiskForMount(mount string, mounts map[string]Mount, mountDevices map[string]string, paths Paths) string {
	if device, ok := mountDevices[mount]; ok {
		if target, err := os.Readlink(paths.SysPath("dev", "block", device)); err == nil {
			name := target[strings.LastIndex(target, "/")+1:]
			slaves, _ := os.ReadDir(paths.SysPath("class", "block", name, "slaves"))
			names := make([]string, 0, len(slaves))
			for _, slave := range slaves {
				names = append(names, slave.Name())
			}
			if whole := BackingWholeDisk(name, names); whole != "" {
				return whole
			}
		}
	}
	if entry, ok := mounts[mount]; ok {
		return WholeDiskForDevice(entry.Device)
	}
	return ""
}

func readThermalZones(paths Paths) *float64 {
	entries, err := os.ReadDir(paths.SysPath("class", "thermal"))
	if err != nil {
		return nil
	}
	var zones []ThermalZone
	for _, entry := range entries {
		name := entry.Name()
		if !strings.HasPrefix(name, "thermal_zone") {
			continue
		}
		if _, err := strconv.Atoi(strings.TrimPrefix(name, "thermal_zone")); err != nil {
			continue
		}
		content, err := os.ReadFile(paths.SysPath("class", "thermal", name, "temp"))
		if err != nil {
			continue
		}
		zones = append(zones, ThermalZone{Name: name, Content: string(content)})
	}
	return ParseThermalZones(zones)
}

func readOSRelease() string {
	data, err := os.ReadFile("/etc/os-release")
	if err != nil {
		return runtime.GOOS
	}
	values := map[string]string{}
	for _, line := range splitLines(string(data)) {
		key, value, ok := strings.Cut(line, "=")
		if ok {
			values[key] = strings.Trim(value, `"`)
		}
	}
	if pretty := values["PRETTY_NAME"]; pretty != "" {
		return pretty
	}
	return strings.TrimSpace(values["NAME"] + " " + values["VERSION"])
}

func kernelRelease() string {
	var uts unix.Utsname
	if err := unix.Uname(&uts); err != nil {
		return ""
	}
	return charsToString(uts.Release[:])
}

func charsToString(chars []byte) string {
	for i, c := range chars {
		if c == 0 {
			return string(chars[:i])
		}
	}
	return string(chars)
}
