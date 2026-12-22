// Package collect turns the machine's counters into one MetricSample. The
// local host runs this in-process; a remote host runs the same code behind the
// agent link, so nothing above it branches on where the numbers came from.
package collect

import (
	"context"
	"math"

	"github.com/srrma/hearth/internal/wire"
)

// HostMetadata is what the agent reports about the machine itself, once per
// connection. Matches wire.HostInfo.
type HostMetadata = wire.HostInfo

// Collector is one host's metric source.
type Collector interface {
	Metadata(ctx context.Context) (HostMetadata, error)
	Collect(ctx context.Context) (wire.MetricSample, error)
}

func Round1(value float64) float64 {
	return math.Round(value*10) / 10
}

// Percentage is guarded against a zero denominator and clamped to 0..100.
func Percentage(part, whole float64) float64 {
	if whole <= 0 {
		return 0
	}
	return Round1(math.Min(100, math.Max(0, part/whole*100)))
}
