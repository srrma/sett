package collect

import (
	"strconv"
	"strings"
)

type NetCounters map[string]IOCounters

type NetIfaceRates struct {
	Name    string
	RxBps   float64
	TxBps   float64
	Up      bool
	Virtual bool
}

type NetSample struct {
	RxBps      float64
	TxBps      float64
	Interfaces []NetIfaceRates
}

// ParseNetDev reads /proc/net/dev. Byte counts per interface; lo, container
// bridges and veth pairs are counted in the interface list but kept out of the
// host total, or a busy container would look like WAN traffic.
func ParseNetDev(text string) NetCounters {
	counters := NetCounters{}
	for _, line := range splitLines(text) {
		colon := strings.IndexByte(line, ':')
		if colon == -1 {
			continue
		}
		name := strings.TrimSpace(line[:colon])
		if name == "" || name == "face" {
			continue
		}
		fields := strings.Fields(line[colon+1:])
		if len(fields) < 9 {
			continue
		}
		rx, err1 := strconv.ParseUint(fields[0], 10, 64)
		tx, err2 := strconv.ParseUint(fields[8], 10, 64)
		if err1 != nil || err2 != nil {
			continue
		}
		counters[name] = IOCounters{Read: rx, Write: tx}
	}
	return counters
}

// Bridges and loopback duplicate traffic that the physical interface already
// counted. A VPN interface (wg, tun, tailscale, zt) is not a duplicate: it is
// often the machine's only uplink, so it stays in the host total.
var virtualPrefixes = []string{"lo", "docker", "veth", "br-", "virbr", "vnet", "tap"}

func IsVirtualInterface(name string) bool {
	for _, prefix := range virtualPrefixes {
		if strings.HasPrefix(name, prefix) {
			return true
		}
	}
	return false
}

func NetSampleOf(previous NetCounters, current NetCounters, seconds float64) NetSample {
	sample := NetSample{Interfaces: []NetIfaceRates{}}
	for name, counters := range current {
		before, seen := previous[name]
		var rx, tx float64
		if seen {
			rx = netRate(before.Read, counters.Read, seconds)
			tx = netRate(before.Write, counters.Write, seconds)
		}
		virtual := IsVirtualInterface(name)
		sample.Interfaces = append(sample.Interfaces, NetIfaceRates{
			Name: name, RxBps: rx, TxBps: tx, Up: true, Virtual: virtual,
		})
		if !virtual {
			sample.RxBps += rx
			sample.TxBps += tx
		}
	}
	sortInterfaces(sample.Interfaces)
	sample.RxBps += 0.5
	sample.TxBps += 0.5
	return NetSample{
		RxBps:      float64(uint64(sample.RxBps)),
		TxBps:      float64(uint64(sample.TxBps)),
		Interfaces: sample.Interfaces,
	}
}

func netRate(before, current uint64, seconds float64) float64 {
	if seconds <= 0 || current < before {
		return 0
	}
	return float64(current-before) / seconds
}

func sortInterfaces(ifaces []NetIfaceRates) {
	for i := 1; i < len(ifaces); i++ {
		for j := i; j > 0 && ifaces[j].Name < ifaces[j-1].Name; j-- {
			ifaces[j], ifaces[j-1] = ifaces[j-1], ifaces[j]
		}
	}
}
