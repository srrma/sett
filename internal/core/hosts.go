package core

import (
	"database/sql"
	"encoding/json"
	"strconv"
	"time"

	"github.com/srrma/hearth/internal/ids"
	"github.com/srrma/hearth/internal/wire"
)

const LocalHostID = "local"

// Host is one row of the hosts table.
type Host struct {
	ID               string
	Name             string
	Kind             string
	Status           string
	PairingTokenHash *string
	HostTokenHash    *string
	AgentPublicKey   *string
	ProtocolVersion  *string
	OSName           *string
	OSVersion        *string
	Kernel           *string
	Arch             *string
	CPUModel         *string
	CPUCores         *int
	MemTotal         *uint64
	DockerVersion    *string
	ComposeVersion   *string
	Labels           string
	Maintenance      bool
	LastSeenAt       *int64
	CreatedAt        int64
}

const hostColumns = `id, name, kind, status, pairing_token_hash, host_token_hash,
	agent_public_key, protocol_version, os_name, os_version, kernel, arch, cpu_model,
	cpu_cores, mem_total, docker_version, compose_version, labels, maintenance,
	last_seen_at, created_at`

type rowScanner interface{ Scan(dest ...any) error }

func scanHost(row rowScanner) (*Host, error) {
	var (
		host                                      Host
		pairing, hostToken, publicKey, protocol   sql.NullString
		osName, osVersion, kernel, arch, cpuModel sql.NullString
		dockerVersion, composeVersion             sql.NullString
		cpuCores, memTotal, lastSeen              sql.NullInt64
		maintenance                               int
	)
	err := row.Scan(
		&host.ID, &host.Name, &host.Kind, &host.Status, &pairing, &hostToken,
		&publicKey, &protocol, &osName, &osVersion, &kernel, &arch, &cpuModel,
		&cpuCores, &memTotal, &dockerVersion, &composeVersion, &host.Labels, &maintenance,
		&lastSeen, &host.CreatedAt,
	)
	if err != nil {
		return nil, err
	}
	host.PairingTokenHash = strPtr(pairing)
	host.HostTokenHash = strPtr(hostToken)
	host.AgentPublicKey = strPtr(publicKey)
	host.ProtocolVersion = strPtr(protocol)
	host.OSName = strPtr(osName)
	host.OSVersion = strPtr(osVersion)
	host.Kernel = strPtr(kernel)
	host.Arch = strPtr(arch)
	host.CPUModel = strPtr(cpuModel)
	host.DockerVersion = strPtr(dockerVersion)
	host.ComposeVersion = strPtr(composeVersion)
	host.CPUCores = intPtr(cpuCores)
	host.MemTotal = u64Ptr(memTotal)
	host.LastSeenAt = i64Ptr(lastSeen)
	host.Maintenance = maintenance == 1
	return &host, nil
}

func strPtr(value sql.NullString) *string {
	if !value.Valid {
		return nil
	}
	v := value.String
	return &v
}

func intPtr(value sql.NullInt64) *int {
	if !value.Valid {
		return nil
	}
	v := int(value.Int64)
	return &v
}

func i64Ptr(value sql.NullInt64) *int64 {
	if !value.Valid {
		return nil
	}
	v := value.Int64
	return &v
}

func u64Ptr(value sql.NullInt64) *uint64 {
	if !value.Valid || value.Int64 < 0 {
		return nil
	}
	v := uint64(value.Int64)
	return &v
}

func anyPtr[T any](value *T) any {
	if value == nil {
		return nil
	}
	return *value
}

// EnsureLocalHost inserts the local row once and refreshes what the machine
// reports. The display name is set once, at insert: a name the owner changes
// later must not be replaced by the hostname on the next boot.
func EnsureLocalHost(db DB, metadata *wire.HostInfo, now int64) (*Host, error) {
	existing, err := GetHost(db, LocalHostID)
	if err != nil {
		return nil, err
	}
	if existing == nil {
		name := "this-machine"
		if metadata != nil && metadata.Hostname != "" {
			name = metadata.Hostname
		}
		if _, err := db.Exec(
			`INSERT INTO hosts (id, name, kind, status, labels, maintenance, created_at)
			 VALUES (?, ?, 'local', 'unknown', '{}', 0, ?)`, LocalHostID, name, now,
		); err != nil {
			return nil, err
		}
	}
	if metadata != nil {
		if _, err := db.Exec(
			`UPDATE hosts SET os_name = ?, kernel = ?, arch = ?, cpu_model = ?, cpu_cores = ?,
			 mem_total = ?, docker_version = ?, compose_version = ? WHERE id = ?`,
			metadata.OS, metadata.Kernel, metadata.Arch, metadata.CPUModel, metadata.Cores,
			metadata.MemTotal, nullableStr(metadata.DockerVersion), nullableStr(metadata.ComposeVersion),
			LocalHostID,
		); err != nil {
			return nil, err
		}
	}
	return GetHost(db, LocalHostID)
}

func nullableStr(value string) any {
	if value == "" {
		return nil
	}
	return value
}

func GetHost(db DB, id string) (*Host, error) {
	row := db.QueryRow(`SELECT `+hostColumns+` FROM hosts WHERE id = ?`, id)
	host, err := scanHost(row)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	return host, err
}

func ListHosts(db DB) ([]*Host, error) {
	rows, err := db.Query(`SELECT ` + hostColumns + ` FROM hosts`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var hosts []*Host
	for rows.Next() {
		host, err := scanHost(rows)
		if err != nil {
			return nil, err
		}
		hosts = append(hosts, host)
	}
	return hosts, rows.Err()
}

// MarkSeen records a real sign of life.
func MarkSeen(db DB, id, status string, now int64) error {
	_, err := db.Exec(`UPDATE hosts SET status = ?, last_seen_at = ? WHERE id = ?`, status, now, id)
	return err
}

// SetHostStatus changes status alone; it must not pretend the host was just seen.
func SetHostStatus(db DB, id, status string) error {
	_, err := db.Exec(`UPDATE hosts SET status = ? WHERE id = ?`, status, id)
	return err
}

func UpdateHostMetadata(db DB, id string, metadata wire.HostInfo, now int64) error {
	_, err := db.Exec(
		`UPDATE hosts SET os_name = ?, kernel = ?, arch = ?, cpu_model = ?, cpu_cores = ?,
		 mem_total = ?, docker_version = ?, compose_version = ?, status = 'online', last_seen_at = ?
		 WHERE id = ?`,
		metadata.OS, metadata.Kernel, metadata.Arch, metadata.CPUModel, metadata.Cores,
		metadata.MemTotal, nullableStr(metadata.DockerVersion), nullableStr(metadata.ComposeVersion),
		now, id,
	)
	return err
}

type CreateAgentHostInput struct {
	Name            *string
	Metadata        wire.HostInfo
	AgentPublicKey  string
	HostTokenHash   string
	ProtocolVersion string
}

func CreateAgentHost(db DB, input CreateAgentHostInput, now int64) (*Host, error) {
	id := ids.NewID()
	name := "new-machine"
	if input.Name != nil && *input.Name != "" {
		name = *input.Name
	} else if input.Metadata.Hostname != "" {
		name = input.Metadata.Hostname
	}
	protocol := input.ProtocolVersion
	if protocol == "" {
		protocol = "1"
	}
	_, err := db.Exec(
		`INSERT INTO hosts (id, name, kind, status, host_token_hash, agent_public_key,
		 protocol_version, os_name, kernel, arch, cpu_model, cpu_cores, mem_total,
		 docker_version, compose_version, labels, maintenance, last_seen_at, created_at)
		 VALUES (?, ?, 'agent', 'online', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', 0, ?, ?)`,
		id, name, input.HostTokenHash, input.AgentPublicKey, protocol, input.Metadata.OS,
		input.Metadata.Kernel, input.Metadata.Arch, input.Metadata.CPUModel, input.Metadata.Cores,
		input.Metadata.MemTotal, nullableStr(input.Metadata.DockerVersion),
		nullableStr(input.Metadata.ComposeVersion), now, now,
	)
	if err != nil {
		return nil, err
	}
	return GetHost(db, id)
}

func UpdateHostProfile(db DB, id string, name *string, labels *map[string]string) (*Host, error) {
	existing, err := GetHost(db, id)
	if err != nil || existing == nil {
		return nil, err
	}
	if name != nil {
		if _, err := db.Exec(`UPDATE hosts SET name = ? WHERE id = ?`, *name, id); err != nil {
			return nil, err
		}
	}
	if labels != nil {
		encoded, err := json.Marshal(*labels)
		if err != nil {
			return nil, err
		}
		if _, err := db.Exec(`UPDATE hosts SET labels = ? WHERE id = ?`, string(encoded), id); err != nil {
			return nil, err
		}
	}
	return GetHost(db, id)
}

func FindHostByHostTokenHash(db DB, hash string) (*Host, error) {
	row := db.QueryRow(`SELECT `+hostColumns+` FROM hosts WHERE host_token_hash = ?`, hash)
	host, err := scanHost(row)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	return host, err
}

func SetHostTokenHash(db DB, id string, hash *string) error {
	_, err := db.Exec(`UPDATE hosts SET host_token_hash = ? WHERE id = ?`, anyPtr(hash), id)
	return err
}

func ParseLabels(value string) map[string]string {
	out := map[string]string{}
	var parsed map[string]any
	if err := json.Unmarshal([]byte(value), &parsed); err != nil {
		// A hand-edited row should not take the dashboard down.
		return out
	}
	for key, entry := range parsed {
		out[key] = toString(entry)
	}
	return out
}

func toString(value any) string {
	switch typed := value.(type) {
	case string:
		return typed
	case float64:
		return trimFloat(typed)
	case bool:
		if typed {
			return "true"
		}
		return "false"
	case nil:
		return ""
	default:
		return ""
	}
}

func trimFloat(value float64) string {
	if value == float64(int64(value)) {
		return itoaInt(int64(value))
	}
	return fmtFloat(value)
}

func ToHostSummary(host *Host, sample *wire.MetricSample) wire.HostSummary {
	var diskPct *float64
	if sample != nil && len(sample.Disk) > 0 {
		highest := sample.Disk[0].Pct
		for _, disk := range sample.Disk[1:] {
			if disk.Pct > highest {
				highest = disk.Pct
			}
		}
		diskPct = &highest
	}
	summary := wire.HostSummary{
		ID: host.ID, Name: host.Name, Kind: wire.HostKind(host.Kind),
		Status: wire.HostStatus(host.Status), LastSeenAt: host.LastSeenAt,
	}
	if sample != nil {
		cpu := sample.CPU.Pct
		memUsed, memTotal := sample.Mem.Used, sample.Mem.Total
		memPct := sample.Mem.Pct
		uptime := sample.UptimeSec
		unavailable := sample.Unavailable
		if unavailable == nil {
			unavailable = []string{}
		}
		summary.Metrics = &wire.HostMetricsSummary{
			CPUPct: &cpu, MemUsed: &memUsed, MemTotal: &memTotal, MemPct: &memPct,
			DiskPct: diskPct, UptimeSec: &uptime, Unavailable: unavailable,
		}
	}
	return summary
}

func ToHostDetail(host *Host) wire.HostDetail {
	return wire.HostDetail{
		ID: host.ID, Name: host.Name, Kind: wire.HostKind(host.Kind),
		Status: wire.HostStatus(host.Status), OSName: host.OSName, OSVersion: host.OSVersion,
		Kernel: host.Kernel, Arch: host.Arch, CPUModel: host.CPUModel, CPUCores: host.CPUCores,
		MemTotal: host.MemTotal, DockerVersion: host.DockerVersion, ComposeVersion: host.ComposeVersion,
		Labels: ParseLabels(host.Labels), Maintenance: host.Maintenance, LastSeenAt: host.LastSeenAt,
	}
}

func defaultNowMs() int64 { return time.Now().UnixMilli() }

func itoaInt(value int64) string { return strconv.FormatInt(value, 10) }

func fmtFloat(value float64) string { return strconv.FormatFloat(value, 'f', -1, 64) }

// trimNumber prints a number the way a person writes it: 90, 0.5, 33.3.
func trimNumber(value float64) string { return strconv.FormatFloat(value, 'f', -1, 64) }
