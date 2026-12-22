package collect

import (
	"strconv"
	"strings"
)

type LoadAverage struct {
	Load1  float64
	Load5  float64
	Load15 float64
}

// ParseLoadavg reads /proc/loadavg. Absent on some minimal kernels, so the
// caller may skip it.
func ParseLoadavg(text string) *LoadAverage {
	fields := strings.Fields(text)
	if len(fields) < 3 {
		return nil
	}
	values := make([]float64, 3)
	for i := 0; i < 3; i++ {
		value, err := strconv.ParseFloat(fields[i], 64)
		if err != nil {
			return nil
		}
		values[i] = value
	}
	return &LoadAverage{Load1: values[0], Load5: values[1], Load15: values[2]}
}

// ParseUptime reads /proc/uptime's first field, in whole seconds.
func ParseUptime(text string) (uint64, bool) {
	fields := strings.Fields(text)
	if len(fields) == 0 {
		return 0, false
	}
	value, err := strconv.ParseFloat(fields[0], 64)
	if err != nil || value < 0 {
		return 0, false
	}
	return uint64(value), true
}
