package collect

import (
	"regexp"
	"strconv"
	"strings"

	"github.com/srrma/hearth/internal/wire"
)

type DiskCounters map[string]IOCounters

type IOCounters struct {
	Read  uint64
	Write uint64
}

type Mount struct {
	Device string
	Mount  string
	FSType string
}

var excludedDevicePrefixes = []string{
	"loop", "ram", "sr", "fd", "dm-", "md", "nbd", "zram", "rbd", "drbd",
}

var partitionPatterns = []*regexp.Regexp{
	regexp.MustCompile(`^(sd[a-z]+|vd[a-z]+|hd[a-z]+|xvd[a-z]+|dasd[a-z]+)\d+$`),
	regexp.MustCompile(`^mmcblk\d+p\d+$`),
	regexp.MustCompile(`^nvme\d+n\d+p\d+$`),
}

var wholeDiskPattern = regexp.MustCompile(
	`^(sd[a-z]+|vd[a-z]+|hd[a-z]+|xvd[a-z]+|dasd[a-z]+|mmcblk\d+|nvme\d+n\d+|pmem\d+)$`,
)

// IsWholeDisk: /proc/diskstats counts whole disks and their partitions
// separately. Summing both double counts, so only whole disks are kept: sda
// yes, sda1 no; nvme0n1 yes, nvme0n1p1 no.
func IsWholeDisk(name string) bool {
	for _, prefix := range excludedDevicePrefixes {
		if strings.HasPrefix(name, prefix) {
			return false
		}
	}
	for _, pattern := range partitionPatterns {
		if pattern.MatchString(name) {
			return false
		}
	}
	return wholeDiskPattern.MatchString(name)
}

// ParseDiskstats: sectors are 512 bytes; fields 5 and 9 are sectors read and
// written.
func ParseDiskstats(text string) DiskCounters {
	counters := DiskCounters{}
	for _, line := range splitLines(text) {
		fields := strings.Fields(line)
		if len(fields) < 10 {
			continue
		}
		name := fields[2]
		if !IsWholeDisk(name) {
			continue
		}
		sectorsRead, err1 := strconv.ParseUint(fields[5], 10, 64)
		sectorsWritten, err2 := strconv.ParseUint(fields[9], 10, 64)
		if err1 != nil || err2 != nil {
			continue
		}
		counters[name] = IOCounters{Read: sectorsRead * 512, Write: sectorsWritten * 512}
	}
	return counters
}

func ParseMounts(text string) []Mount {
	var mounts []Mount
	for _, line := range splitLines(text) {
		fields := strings.Fields(line)
		if len(fields) < 3 {
			continue
		}
		mounts = append(mounts, Mount{
			Device: unescapeMount(fields[0]),
			Mount:  unescapeMount(fields[1]),
			FSType: fields[2],
		})
	}
	return mounts
}

// ParseMountInfo: /proc/self/mountinfo names each mount's device by
// major:minor, which is how a mount on an LVM volume (/dev/mapper/vg-root) is
// traced back to a real disk. The mount point is field 5 and the device field
// 3, 1-based.
func ParseMountInfo(text string) map[string]string {
	devices := map[string]string{}
	for _, line := range splitLines(text) {
		fields := strings.Fields(line)
		if len(fields) < 5 {
			continue
		}
		device, mount := fields[2], fields[4]
		if ok := regexp.MustCompile(`^\d+:\d+$`).MatchString(device); ok {
			devices[unescapeMount(mount)] = device
		}
	}
	return devices
}

// BackingWholeDisk: a device-mapper volume is not in /proc/diskstats in a
// usable way; its backing partition is. One level of `slaves` is enough for
// plain LVM.
func BackingWholeDisk(deviceName string, slaves []string) string {
	if IsWholeDisk(deviceName) {
		return deviceName
	}
	for _, slave := range slaves {
		if whole := WholeDiskForDevice("/dev/" + slave); whole != "" {
			return whole
		}
	}
	// shortcut: one level of slaves; LVM on LUKS needs a recursive walk
	return ""
}

var (
	sdPartPattern   = regexp.MustCompile(`^(sd[a-z]+|vd[a-z]+|hd[a-z]+|xvd[a-z]+|dasd[a-z]+)\d+$`)
	nvmePartPattern = regexp.MustCompile(`^(mmcblk\d+|nvme\d+n\d+)p\d+$`)
)

// WholeDiskForDevice: /dev/sda2 and /dev/nvme0n1p1 belong to sda and nvme0n1.
func WholeDiskForDevice(device string) string {
	name := strings.TrimPrefix(device, "/dev/")
	if strings.HasPrefix(name, "mapper/") || strings.Contains(name, "/") {
		return ""
	}
	if IsWholeDisk(name) {
		return name
	}
	stripped := sdPartPattern.ReplaceAllString(name, "$1")
	stripped = nvmePartPattern.ReplaceAllString(stripped, "$1")
	if stripped == name {
		return ""
	}
	return stripped
}

var excludedFSTypes = map[string]bool{
	"tmpfs": true, "devtmpfs": true, "overlay": true, "squashfs": true,
	"proc": true, "sysfs": true, "cgroup": true, "cgroup2": true, "nsfs": true,
	"ramfs": true, "autofs": true, "debugfs": true, "tracefs": true,
	"securityfs": true, "pstore": true, "bpf": true, "configfs": true,
	"fusectl": true, "mqueue": true, "hugetlbfs": true, "devpts": true,
	"efivarfs": true, "binfmt_misc": true,
}

var excludedMountPrefixes = []string{"/proc", "/sys", "/snap", "/run", "/dev", "/var/lib/docker"}

var keptMountPrefixes = []string{"/home", "/var", "/srv", "/mnt", "/media"}

// ShouldReportMount is the degradation matrix's "restricting filesystem" row:
// a container overlay or a tmpfs must never be shown as a 100 % full root
// filesystem.
func ShouldReportMount(mount, fsType string, sizeBytes uint64) bool {
	if excludedFSTypes[fsType] {
		return false
	}
	for _, prefix := range excludedMountPrefixes {
		if mount == prefix || strings.HasPrefix(mount, prefix+"/") {
			return false
		}
	}
	if mount == "/" {
		return true
	}
	for _, prefix := range keptMountPrefixes {
		if mount == prefix || strings.HasPrefix(mount, prefix+"/") {
			return true
		}
	}
	return sizeBytes >= 1024*1024*1024
}

type DiskRates map[string]IOCounters

func DiskRate(previous, current DiskCounters, seconds float64) DiskRates {
	rates := DiskRates{}
	for name, counters := range current {
		before, seen := previous[name]
		var read, write float64
		if seen && seconds > 0 {
			if counters.Read > before.Read {
				read = float64(counters.Read-before.Read) / seconds
			}
			if counters.Write > before.Write {
				write = float64(counters.Write-before.Write) / seconds
			}
		}
		rates[name] = IOCounters{Read: uint64(read + 0.5), Write: uint64(write + 0.5)}
	}
	return rates
}

func unescapeMount(value string) string {
	replacer := strings.NewReplacer(`\040`, " ", `\011`, "\t", `\012`, "\n", `\134`, `\`)
	return replacer.Replace(value)
}

// SortDisk orders filesystems by mount point, as the UI lists them.
func SortDisk(disks []wire.DiskInfo) {
	for i := 1; i < len(disks); i++ {
		for j := i; j > 0 && disks[j].Mount < disks[j-1].Mount; j-- {
			disks[j], disks[j-1] = disks[j-1], disks[j]
		}
	}
}
