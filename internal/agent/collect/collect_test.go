package collect

import (
	"os"
	"path/filepath"
	"testing"
)

func fixture(t *testing.T, name string) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", name))
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestMemory(t *testing.T) {
	info := ParseMeminfo(fixture(t, "proc/meminfo"))
	if info.Total != 16_384_000*1024 {
		t.Fatalf("total = %d", info.Total)
	}
	if info.Available != 9_800_000*1024 {
		t.Fatalf("available = %d", info.Available)
	}
	mem := BuildMem(info)
	if mem.Used != (16_384_000-9_800_000)*1024 {
		t.Fatalf("used = %d", mem.Used)
	}
	if mem.Pct != 40.2 {
		t.Fatalf("pct = %v", mem.Pct)
	}
	if swap := BuildSwap(info); swap != nil {
		t.Fatalf("swap = %+v, want nil", swap)
	}
}

func TestSwapWhenPresent(t *testing.T) {
	info := ParseMeminfo("MemTotal: 1000 kB\nMemAvailable: 500 kB\nSwapTotal: 2000 kB\nSwapFree: 1500 kB\n")
	swap := BuildSwap(info)
	if swap == nil || swap.Used != 500*1024 || swap.Total != 2000*1024 || swap.Pct == nil || *swap.Pct != 25 {
		t.Fatalf("swap = %+v", swap)
	}
}

func TestMemoryFallbackWithoutMemAvailable(t *testing.T) {
	info := ParseMeminfo("MemTotal: 1000 kB\nMemFree: 200 kB\nBuffers: 50 kB\nCached: 150 kB\n")
	if info.Available != 400*1024 {
		t.Fatalf("available = %d", info.Available)
	}
	if !info.HasCached || info.Cached != 150*1024 {
		t.Fatalf("cached = %d", info.Cached)
	}
}

func TestCPUUsage(t *testing.T) {
	cores := func(busy int) string {
		out := ""
		for i := 0; i < 4; i++ {
			if i > 0 {
				out += "\n"
			}
			out += "cpu" + itoa(i) + " " + itoa(busy) + " 0 0 " + itoa(busy) + " 0 0 0 0 0 0"
		}
		return out
	}
	before := ParseProcStat("cpu  200 0 0 700 100 0 0 0 0 0\n" + cores(100))
	after := ParseProcStat("cpu  400 0 0 900 100 0 0 0 0 0\n" + cores(150))
	if before == nil || after == nil {
		t.Fatal("parse failed")
	}
	pct, perCore := CPUUsage(*before, *after)
	if pct != 50 {
		t.Fatalf("pct = %v", pct)
	}
	for _, core := range perCore {
		if core != 50 {
			t.Fatalf("perCore = %v", perCore)
		}
	}
	if ParseProcStat("") != nil || ParseProcStat("intr 1 2 3") != nil {
		t.Fatal("unreadable /proc/stat was not nil")
	}
}

func TestLoadAndUptime(t *testing.T) {
	load := ParseLoadavg(fixture(t, "proc/loadavg"))
	if load == nil || load.Load1 != 0.8 || load.Load5 != 0.6 || load.Load15 != 0.5 {
		t.Fatalf("load = %+v", load)
	}
	uptime, ok := ParseUptime(fixture(t, "proc/uptime"))
	if !ok || uptime != 1_036_800 {
		t.Fatalf("uptime = %d %v", uptime, ok)
	}
	if _, ok := ParseUptime("garbage"); ok {
		t.Fatal("garbage uptime was accepted")
	}
}

func TestTemperature(t *testing.T) {
	if ParseThermalZones(nil) != nil {
		t.Fatal("no zones was not nil")
	}
	if ParseThermalZones([]ThermalZone{{Name: "thermal_zone0", Content: "0\n"}}) != nil {
		t.Fatal("0 C was reported")
	}
	if ParseThermalZones([]ThermalZone{{Name: "thermal_zone0", Content: "-274000\n"}}) != nil {
		t.Fatal("a negative zone was reported")
	}
	got := ParseThermalZones([]ThermalZone{
		{Name: "thermal_zone0", Content: "45000\n"},
		{Name: "thermal_zone1", Content: "52000\n"},
	})
	if got == nil || *got != 52 {
		t.Fatalf("temp = %v", got)
	}
}

func TestDisk(t *testing.T) {
	counters := ParseDiskstats(fixture(t, "proc/diskstats"))
	for _, name := range []string{"sda1", "nvme0n1p1", "loop0", "dm-0"} {
		if _, ok := counters[name]; ok {
			t.Fatalf("%s should not be a whole disk", name)
		}
	}
	if got := counters["sda"]; got.Read != 2000*512 || got.Write != 4000*512 {
		t.Fatalf("sda = %+v", got)
	}
	rates := DiskRate(
		DiskCounters{"sda": {}},
		DiskCounters{"sda": {Read: 1024, Write: 2048}},
		2,
	)
	if rates["sda"].Read != 512 || rates["sda"].Write != 1024 {
		t.Fatalf("rates = %+v", rates["sda"])
	}
}

func TestWholeDisk(t *testing.T) {
	cases := map[string]bool{
		"sda": true, "sda1": false, "nvme0n1": true, "nvme0n1p1": false,
		"mmcblk0": true, "mmcblk0p1": false,
	}
	for name, want := range cases {
		if got := IsWholeDisk(name); got != want {
			t.Fatalf("IsWholeDisk(%q) = %v", name, got)
		}
	}
	if got := WholeDiskForDevice("/dev/sda1"); got != "sda" {
		t.Fatalf("sda1 -> %q", got)
	}
	if got := WholeDiskForDevice("/dev/nvme0n1p2"); got != "nvme0n1" {
		t.Fatalf("nvme -> %q", got)
	}
	if got := WholeDiskForDevice("/dev/mapper/vg-root"); got != "" {
		t.Fatalf("mapper -> %q", got)
	}
}

func TestMounts(t *testing.T) {
	mounts := ParseMounts(fixture(t, "proc/mounts"))
	found := false
	for _, entry := range mounts {
		if entry.Mount == "/home/me backup" {
			found = true
		}
	}
	if !found {
		t.Fatal("escaped mount path was not unescaped")
	}
	cases := []struct {
		mount, fsType string
		size          uint64
		want          bool
	}{
		{"/", "ext4", 500e9, true},
		{"/run", "tmpfs", 300e6, false},
		{"/var/lib/docker/overlay2/abc/merged", "overlay", 900e9, false},
		{"/srv", "ext4", 100e9, true},
		{"/weird", "ext4", 500e6, false},
	}
	for _, c := range cases {
		if got := ShouldReportMount(c.mount, c.fsType, c.size); got != c.want {
			t.Fatalf("ShouldReportMount(%q, %q) = %v", c.mount, c.fsType, got)
		}
	}
}

func TestMountInfoAndLVM(t *testing.T) {
	info := ParseMountInfo(
		"36 35 253:0 / / rw,relatime - ext4 /dev/mapper/vg-root rw\n" +
			"37 36 8:1 / /boot ext4 rw,relatime - ext4 /dev/sda1 rw\n",
	)
	if info["/"] != "253:0" || info["/boot"] != "8:1" {
		t.Fatalf("mountinfo = %+v", info)
	}
	if got := BackingWholeDisk("dm-0", []string{"sda3"}); got != "sda" {
		t.Fatalf("lvm -> %q", got)
	}
	if got := BackingWholeDisk("dm-0", []string{"nvme0n1p2"}); got != "nvme0n1" {
		t.Fatalf("nvme lvm -> %q", got)
	}
	if got := BackingWholeDisk("sda", nil); got != "sda" {
		t.Fatalf("sda -> %q", got)
	}
	if got := BackingWholeDisk("dm-0", nil); got != "" {
		t.Fatalf("unbacked dm -> %q", got)
	}
}

func TestNetwork(t *testing.T) {
	before := ParseNetDev(fixture(t, "proc/net/dev"))
	after := ParseNetDev(replaceAll(fixture(t, "proc/net/dev"), map[string]string{
		"    lo:  100000":  "    lo:  999000",
		"  eth0: 5000000":  "  eth0: 5002000",
		"docker0:  300000": "docker0:  600000",
		"veth123:   50000": "veth123:  999000",
	}))
	sample := NetSampleOf(before, after, 1)
	if uint64(sample.RxBps) != 2000 {
		t.Fatalf("rx = %v", sample.RxBps)
	}
	if uint64(sample.TxBps) != 0 {
		t.Fatalf("tx = %v", sample.TxBps)
	}
	virtual := map[string]bool{}
	for _, iface := range sample.Interfaces {
		virtual[iface.Name] = iface.Virtual
	}
	if !virtual["lo"] || virtual["eth0"] {
		t.Fatalf("virtual flags = %+v", virtual)
	}
	if !IsVirtualInterface("veth123") || IsVirtualInterface("eth0") {
		t.Fatal("veth classification is wrong")
	}
	if IsVirtualInterface("wg0") || IsVirtualInterface("tailscale0") {
		t.Fatal("a VPN interface was called virtual")
	}
}

func itoa(value int) string {
	if value == 0 {
		return "0"
	}
	digits := ""
	for value > 0 {
		digits = string(rune('0'+value%10)) + digits
		value /= 10
	}
	return digits
}

func replaceAll(text string, replacements map[string]string) string {
	for from, to := range replacements {
		text = replaceFirst(text, from, to)
	}
	return text
}

func replaceFirst(text, from, to string) string {
	for i := 0; i+len(from) <= len(text); i++ {
		if text[i:i+len(from)] == from {
			return text[:i] + to + text[i+len(from):]
		}
	}
	return text
}
