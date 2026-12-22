package collect

import (
	"math"
	"strconv"
	"strings"
)

// Temperature. Each thermal zone exposes its reading in millidegrees; the
// hottest real zone wins. A virtual machine usually exposes nothing at all,
// and that is a legitimate answer: nil plus "unavailable", never 0 C.

type ThermalZone struct {
	Name    string
	Content string
}

func ParseThermalZones(zones []ThermalZone) *float64 {
	var hottest float64
	found := false
	for _, zone := range zones {
		raw, err := strconv.Atoi(strings.TrimSpace(zone.Content))
		if err != nil {
			continue
		}
		celsius := float64(raw) / 1000
		// 0 and absurd values are sensors that are present but not wired up.
		if celsius > 0 && celsius < 150 {
			if !found || celsius > hottest {
				hottest = celsius
				found = true
			}
		}
	}
	if !found {
		return nil
	}
	value := math.Round(hottest*10) / 10
	return &value
}
