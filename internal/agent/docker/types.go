// Package docker is Hearth's deliberately narrow wrapper around the Docker
// Engine API. The socket is root-equivalent: only the operations the app page
// needs are exposed, and there is no raw-API escape hatch.
package docker

import "github.com/srrma/hearth/internal/wire"

type ContainerSummary struct {
	ID          string
	Name        string
	Image       string
	ImageDigest *string
	State       wire.AppState
	Health      wire.AppHealth
	ExitCode    *int
	Ports       []wire.AppPort
	Labels      map[string]string
	CreatedAt   *int64
	StartedAt   *int64
}

type MountInfo struct {
	Type        string
	Source      string
	Destination string
	ReadOnly    bool
}

type ContainerDetail struct {
	ContainerSummary
	Limits wire.AppLimits
	Env    []wire.AppEnv
	Mounts []MountInfo
	// TTY decides raw versus multiplexed streams; getting it wrong is the
	// classic 8-byte-header garbage bug.
	TTY bool
}

type ContainerStat struct {
	wire.AppStatsNow
	RxTotal    uint64
	TxTotal    uint64
	ReadTotal  uint64
	WriteTotal uint64
}
