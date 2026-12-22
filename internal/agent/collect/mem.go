package collect

import (
	"strconv"
	"strings"

	"github.com/srrma/hearth/internal/wire"
)

// /proc/meminfo. `used` is total minus available, never free's "used" column,
// which double counts buffers and cache.

type MemInfo struct {
	Total     uint64
	Available uint64
	Cached    uint64
	HasCached bool
	SwapTotal uint64
	SwapFree  uint64
}

func ParseMeminfo(text string) MemInfo {
	fields := map[string]uint64{}
	for _, line := range splitLines(text) {
		parts := strings.Fields(line)
		if len(parts) < 2 || !strings.HasSuffix(parts[0], ":") {
			continue
		}
		value, err := strconv.ParseUint(parts[1], 10, 64)
		if err != nil {
			continue
		}
		fields[strings.TrimSuffix(parts[0], ":")] = value * 1024
	}

	cachedRaw := fields["Cached"] + fields["SReclaimable"]
	available, ok := fields["MemAvailable"]
	if !ok {
		available = fields["MemFree"] + fields["Buffers"] + cachedRaw
	}
	_, hasCached := fields["Cached"]
	return MemInfo{
		Total:     fields["MemTotal"],
		Available: available,
		Cached:    cachedRaw,
		HasCached: hasCached,
		SwapTotal: fields["SwapTotal"],
		SwapFree:  fields["SwapFree"],
	}
}

func BuildMem(info MemInfo) wire.MemInfo {
	used := subClamped(info.Total, info.Available)
	sample := wire.MemInfo{
		Used:      used,
		Total:     info.Total,
		Available: info.Available,
		Pct:       Percentage(float64(used), float64(info.Total)),
	}
	if info.HasCached {
		cached := info.Cached
		sample.Cached = &cached
	}
	return sample
}

// BuildSwap: no swap (or a zram-only host with none configured) is nil, never
// a 0/0 bar.
func BuildSwap(info MemInfo) *wire.SwapInfo {
	if info.SwapTotal == 0 {
		return nil
	}
	used := subClamped(info.SwapTotal, info.SwapFree)
	pct := Percentage(float64(used), float64(info.SwapTotal))
	return &wire.SwapInfo{Used: used, Total: info.SwapTotal, Pct: &pct}
}

func subClamped(a, b uint64) uint64 {
	if b >= a {
		return 0
	}
	return a - b
}
