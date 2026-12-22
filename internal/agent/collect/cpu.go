package collect

// /proc/stat's `cpu` and `cpuN` lines, in jiffies. Machine-local no-flow: idle
// plus iowait is time the CPU was not doing work.

type CPUTicks struct {
	Busy  uint64
	Total uint64
}

type CPUSnapshot struct {
	Total CPUTicks
	Cores []CPUTicks
}

func ParseProcStat(text string) *CPUSnapshot {
	var (
		total *CPUTicks
		cores []CPUTicks
	)
	for _, line := range splitLines(text) {
		name, rest, ok := cutField(line)
		if !ok || len(name) < 3 || name[:3] != "cpu" {
			continue
		}
		if name != "cpu" && !allDigits(name[3:]) {
			continue
		}
		fields := parseUints(rest, 8)
		if len(fields) < 4 {
			continue
		}
		for len(fields) < 8 {
			fields = append(fields, 0)
		}
		var sum uint64
		for _, value := range fields[:8] {
			sum += value
		}
		entry := CPUTicks{Busy: sum - fields[3] - fields[4], Total: sum}
		if name == "cpu" {
			e := entry
			total = &e
		} else {
			cores = append(cores, entry)
		}
	}
	if total == nil {
		return nil
	}
	return &CPUSnapshot{Total: *total, Cores: cores}
}

// CPUUsage returns percentages from the difference between two readings. On
// the first reading there is no difference, so the caller takes a second one
// rather than report a zero it cannot justify.
func CPUUsage(previous, current CPUSnapshot) (pct float64, perCore []float64) {
	pct = cpuPercentage(previous.Total, current.Total)
	if len(current.Cores) > 0 && len(current.Cores) == len(previous.Cores) {
		perCore = make([]float64, len(current.Cores))
		for i, core := range current.Cores {
			perCore[i] = cpuPercentage(previous.Cores[i], core)
		}
	}
	return pct, perCore
}

func cpuPercentage(previous, current CPUTicks) float64 {
	totalDelta := current.Total - previous.Total
	if current.Total < previous.Total || totalDelta == 0 {
		return 0
	}
	busyDelta := current.Busy - previous.Busy
	if current.Busy < previous.Busy {
		return 0
	}
	return Round1(mathClamp(float64(busyDelta)/float64(totalDelta)*100, 0, 100))
}

func mathClamp(value, low, high float64) float64 {
	if value < low {
		return low
	}
	if value > high {
		return high
	}
	return value
}
