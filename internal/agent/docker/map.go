package docker

import (
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/srrma/hearth/internal/wire"
)

// The fields of Docker's list and inspect responses that Hearth uses.

type rawContainer struct {
	ID     string   `json:"Id"`
	Names  []string `json:"Names"`
	Name   string   `json:"Name"`
	Image  string   `json:"Image"`
	State  any      `json:"State"`
	Status string   `json:"Status"`
	Ports  []struct {
		PrivatePort int    `json:"PrivatePort"`
		PublicPort  int    `json:"PublicPort"`
		Type        string `json:"Type"`
	} `json:"Ports"`
	Labels  map[string]string `json:"Labels"`
	Created createdTime       `json:"Created"`
	Mounts  []struct {
		Type        string `json:"Type"`
		Name        string `json:"Name"`
		Source      string `json:"Source"`
		Destination string `json:"Destination"`
		RW          bool   `json:"RW"`
	} `json:"Mounts"`
	Config struct {
		Tty          bool           `json:"Tty"`
		Env          []string       `json:"Env"`
		ExposedPorts map[string]any `json:"ExposedPorts"`
	} `json:"Config"`
	HostConfig struct {
		NanoCpus   int64  `json:"NanoCpus"`
		Memory     int64  `json:"Memory"`
		MemorySwap int64  `json:"MemorySwap"`
		PidsLimit  *int64 `json:"PidsLimit"`
	} `json:"HostConfig"`
	NetworkSettings struct {
		Ports map[string][]struct {
			HostIP   string `json:"HostIp"`
			HostPort string `json:"HostPort"`
		} `json:"Ports"`
	} `json:"NetworkSettings"`
	RepoDigests []string `json:"RepoDigests"`
}

// createdTime reads Docker's two spellings: unix seconds in the list
// response, an RFC3339 date in inspect. Both become UTC milliseconds.
type createdTime int64

func (c *createdTime) UnmarshalJSON(data []byte) error {
	text := string(data)
	if text == "null" {
		*c = 0
		return nil
	}
	if len(text) > 0 && text[0] == '"' {
		var value string
		if err := json.Unmarshal(data, &value); err != nil {
			return err
		}
		if parsed, err := time.Parse(time.RFC3339Nano, value); err == nil {
			*c = createdTime(parsed.UnixMilli())
			return nil
		}
		if seconds, err := strconv.ParseInt(value, 10, 64); err == nil {
			*c = createdTime(seconds * 1000)
		}
		return nil
	}
	var seconds float64
	if err := json.Unmarshal(data, &seconds); err != nil {
		return err
	}
	*c = createdTime(int64(seconds * 1000))
	return nil
}

func (c createdTime) Millis() int64 { return int64(c) }

type rawContainerState struct {
	Status    string `json:"Status"`
	ExitCode  int    `json:"ExitCode"`
	StartedAt string `json:"StartedAt"`
	Health    *struct {
		Status string `json:"Status"`
	} `json:"Health"`
}

func inspectState(raw *rawContainer) rawContainerState {
	if text, ok := raw.State.(string); ok {
		_ = text
		return rawContainerState{}
	}
	encoded, err := json.Marshal(raw.State)
	if err != nil {
		return rawContainerState{}
	}
	var state rawContainerState
	_ = json.Unmarshal(encoded, &state)
	return state
}

func stateName(raw *rawContainer) string {
	if text, ok := raw.State.(string); ok {
		return text
	}
	return inspectState(raw).Status
}

var validStates = map[wire.AppState]bool{
	wire.AppStateRunning: true, wire.AppStateExited: true, wire.AppStatePaused: true,
	wire.AppStateCreated: true, wire.AppStateRestarting: true, wire.AppStateDead: true,
}

// ParseHealth: `docker ps` puts health in the free-text Status column.
func ParseHealth(status string) wire.AppHealth {
	switch {
	case strings.Contains(status, "(healthy)"):
		return wire.AppHealthHealthy
	case strings.Contains(status, "(unhealthy)"):
		return wire.AppHealthUnhealthy
	case strings.Contains(status, "(health: starting)"):
		return wire.AppHealthStarting
	default:
		return wire.AppHealthNone
	}
}

var exitedPattern = regexp.MustCompile(`Exited \((\d+)\)`)

// ParseExitCode: `docker ps` reports the code of an exited container only in
// this text.
func ParseExitCode(status string) *int {
	match := exitedPattern.FindStringSubmatch(status)
	if match == nil {
		return nil
	}
	code, err := strconv.Atoi(match[1])
	if err != nil {
		return nil
	}
	return &code
}

func ParseState(state string) wire.AppState {
	if validStates[wire.AppState(state)] {
		return wire.AppState(state)
	}
	return wire.AppStateDead
}

func uniquePorts(ports []wire.AppPort) []wire.AppPort {
	seen := map[string]bool{}
	out := make([]wire.AppPort, 0, len(ports))
	for _, port := range ports {
		public := ""
		if port.PublicPort != nil {
			public = strconv.Itoa(*port.PublicPort)
		}
		key := fmt.Sprintf("%d/%s:%s", port.PrivatePort, port.Type, public)
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, port)
	}
	return out
}

func mapPortsFromList(raw *rawContainer) []wire.AppPort {
	ports := make([]wire.AppPort, 0, len(raw.Ports))
	for _, port := range raw.Ports {
		if port.Type == "" {
			continue
		}
		var public *int
		if port.PublicPort > 0 {
			value := port.PublicPort
			public = &value
		}
		ports = append(ports, wire.AppPort{PrivatePort: port.PrivatePort, PublicPort: public, Type: port.Type})
	}
	return uniquePorts(ports)
}

func mapPortsFromInspect(raw *rawContainer) []wire.AppPort {
	var ports []wire.AppPort
	for key, bindings := range raw.NetworkSettings.Ports {
		portText, portType, ok := strings.Cut(key, "/")
		if !ok {
			portType = "tcp"
		}
		privatePort, err := strconv.Atoi(portText)
		if err != nil {
			continue
		}
		if len(bindings) == 0 {
			ports = append(ports, wire.AppPort{PrivatePort: privatePort, Type: portType})
			continue
		}
		for _, binding := range bindings {
			// A binding with no host port is an empty string, which would parse as 0.
			var public *int
			if value, err := strconv.Atoi(binding.HostPort); err == nil && value >= 1 && value <= 65535 {
				public = &value
			}
			ports = append(ports, wire.AppPort{PrivatePort: privatePort, PublicPort: public, Type: portType})
		}
	}
	return uniquePorts(ports)
}

func mapLimits(raw *rawContainer) wire.AppLimits {
	positive := func(value int64) *uint64 {
		if value > 0 {
			v := uint64(value)
			return &v
		}
		return nil
	}
	limits := wire.AppLimits{
		NanoCPUs:   positive(raw.HostConfig.NanoCpus),
		Memory:     positive(raw.HostConfig.Memory),
		MemorySwap: positive(raw.HostConfig.MemorySwap),
	}
	if raw.HostConfig.PidsLimit != nil && *raw.HostConfig.PidsLimit > 0 {
		v := *raw.HostConfig.PidsLimit
		limits.PidsLimit = &v
	}
	return limits
}

func mapSummary(raw *rawContainer) ContainerSummary {
	name := ""
	if len(raw.Names) > 0 {
		name = raw.Names[0]
	} else {
		name = raw.Name
	}
	name = strings.TrimPrefix(name, "/")
	summary := ContainerSummary{
		ID:       raw.ID,
		Name:     name,
		Image:    raw.Image,
		State:    ParseState(stateName(raw)),
		Health:   ParseHealth(raw.Status),
		ExitCode: ParseExitCode(raw.Status),
		Ports:    mapPortsFromList(raw),
		Labels:   raw.Labels,
	}
	if summary.Labels == nil {
		summary.Labels = map[string]string{}
	}
	if ms := raw.Created.Millis(); ms > 0 {
		summary.CreatedAt = &ms
	}
	return summary
}

func mapDetail(raw *rawContainer) ContainerDetail {
	base := mapSummary(raw)
	state := inspectState(raw)
	if len(raw.RepoDigests) > 0 {
		if _, digest, ok := strings.Cut(raw.RepoDigests[0], "@"); ok {
			base.ImageDigest = &digest
		}
	}
	base.State = ParseState(state.Status)
	switch state.Health {
	case nil:
	default:
		switch state.Health.Status {
		case "healthy":
			base.Health = wire.AppHealthHealthy
		case "unhealthy":
			base.Health = wire.AppHealthUnhealthy
		case "starting":
			base.Health = wire.AppHealthStarting
		}
	}
	if state.ExitCode != 0 || base.State == wire.AppStateExited {
		code := state.ExitCode
		base.ExitCode = &code
	}
	if started, ok := isoToMs(state.StartedAt); ok {
		base.StartedAt = &started
	}
	if len(raw.NetworkSettings.Ports) > 0 {
		base.Ports = mapPortsFromInspect(raw)
	}

	detail := ContainerDetail{
		ContainerSummary: base,
		Limits:           mapLimits(raw),
		Env:              []wire.AppEnv{},
		Mounts:           []MountInfo{},
	}
	for _, entry := range raw.Config.Env {
		key, value, _ := strings.Cut(entry, "=")
		detail.Env = append(detail.Env, RedactEnv(key, value))
	}
	for _, mount := range raw.Mounts {
		source := mount.Name
		if source == "" {
			source = mount.Source
		}
		kind := mount.Type
		if kind == "" {
			kind = "bind"
		}
		detail.Mounts = append(detail.Mounts, MountInfo{
			Type: kind, Source: source, Destination: mount.Destination, ReadOnly: !mount.RW,
		})
	}
	return detail
}

func isoToMs(value string) (int64, bool) {
	if value == "" {
		return 0, false
	}
	parsed, err := time.Parse(time.RFC3339Nano, value)
	if err != nil || parsed.UnixMilli() <= 0 {
		return 0, false
	}
	return parsed.UnixMilli(), true
}

var (
	secretKeyPattern   = regexp.MustCompile(`(?i)PASSWORD|SECRET|TOKEN|KEY|PASS|API|AUTH|DSN|CREDENTIAL|DATABASE_URL|CONNECTION_STRING`)
	secretValuePattern = regexp.MustCompile(`://[^\s/@:]+:[^\s/@]+@`)
	privateKeyPattern  = regexp.MustCompile(`-----BEGIN [A-Z ]*PRIVATE KEY-----`)
)

// RedactEnv: Docker returns env values verbatim. Anything whose key looks like
// a credential leaves the machine as dots, so a screenshot of the UI is not a
// leak. A neutral key can still hold a credential in its value.
func RedactEnv(key, value string) wire.AppEnv {
	secret := secretKeyPattern.MatchString(key) ||
		secretValuePattern.MatchString(value) ||
		privateKeyPattern.MatchString(value)
	if secret {
		return wire.AppEnv{Key: key, Value: "••••", Redacted: true}
	}
	return wire.AppEnv{Key: key, Value: value}
}

type rawStats struct {
	CPUStats struct {
		CPUUsage struct {
			TotalUsage  uint64   `json:"total_usage"`
			PercpuUsage []uint64 `json:"percpu_usage"`
		} `json:"cpu_usage"`
		SystemCPUUsage uint64 `json:"system_cpu_usage"`
		OnlineCPUs     uint32 `json:"online_cpus"`
	} `json:"cpu_stats"`
	PreCPUStats struct {
		CPUUsage struct {
			TotalUsage uint64 `json:"total_usage"`
		} `json:"cpu_usage"`
		SystemCPUUsage uint64 `json:"system_cpu_usage"`
	} `json:"precpu_stats"`
	MemoryStats struct {
		Usage uint64            `json:"usage"`
		Limit uint64            `json:"limit"`
		Stats map[string]uint64 `json:"stats"`
	} `json:"memory_stats"`
	Networks map[string]struct {
		RxBytes uint64 `json:"rx_bytes"`
		TxBytes uint64 `json:"tx_bytes"`
	} `json:"networks"`
	BlkioStats struct {
		IOServiceBytesRecursive []struct {
			Op    string `json:"op"`
			Value uint64 `json:"value"`
		} `json:"io_service_bytes_recursive"`
	} `json:"blkio_stats"`
}

// MapStats: cgroup v1 uses `cache`, v2 uses `inactive_file`; use whichever is
// there. A "limit" that is the whole machine is no limit, so it reads as null.
func MapStats(raw rawStats, ts int64, hostMemoryBytes uint64) ContainerStat {
	cpuDelta := raw.CPUStats.CPUUsage.TotalUsage - raw.PreCPUStats.CPUUsage.TotalUsage
	systemDelta := raw.CPUStats.SystemCPUUsage - raw.PreCPUStats.SystemCPUUsage
	cores := float64(raw.CPUStats.OnlineCPUs)
	if cores == 0 {
		cores = float64(len(raw.CPUStats.CPUUsage.PercpuUsage))
	}
	if cores == 0 {
		cores = 1
	}
	cpuPct := 0.0
	if systemDelta > 0 && cpuDelta > 0 && raw.CPUStats.CPUUsage.TotalUsage >= raw.PreCPUStats.CPUUsage.TotalUsage {
		cpuPct = float64(cpuDelta) / float64(systemDelta) * cores * 100
	}

	cache := raw.MemoryStats.Stats["inactive_file"]
	if cache == 0 {
		cache = raw.MemoryStats.Stats["cache"]
	}
	usage := raw.MemoryStats.Usage
	limit := raw.MemoryStats.Limit
	var memLimit *uint64
	if limit > 0 && limit < 1e15 && !(hostMemoryBytes > 0 && limit >= hostMemoryBytes) {
		value := limit
		memLimit = &value
	}

	var rxTotal, txTotal uint64
	for _, network := range raw.Networks {
		rxTotal += network.RxBytes
		txTotal += network.TxBytes
	}
	var readTotal, writeTotal uint64
	for _, entry := range raw.BlkioStats.IOServiceBytesRecursive {
		switch entry.Op {
		case "Read":
			readTotal += entry.Value
		case "Write":
			writeTotal += entry.Value
		}
	}

	var memUsed uint64
	if usage > cache {
		memUsed = usage - cache
	}

	return ContainerStat{
		AppStatsNow: wire.AppStatsNow{
			TS:       ts,
			CPUPct:   round1(cpuPct),
			MemUsed:  memUsed,
			MemLimit: memLimit,
		},
		RxTotal: rxTotal, TxTotal: txTotal, ReadTotal: readTotal, WriteTotal: writeTotal,
	}
}

func round1(value float64) float64 {
	return math.Round(value*10) / 10
}
