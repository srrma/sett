package wire

// REST response bodies. The browser validates what it received and the
// server validates what it sends, so neither side invents a field alone.

type HostKind string

const (
	HostKindLocal HostKind = "local"
	HostKindAgent HostKind = "agent"
)

type HostStatus string

const (
	HostStatusOnline   HostStatus = "online"
	HostStatusOffline  HostStatus = "offline"
	HostStatusDegraded HostStatus = "degraded"
	HostStatusUnknown  HostStatus = "unknown"
)

type Role string

const (
	RoleAdmin    Role = "admin"
	RoleOperator Role = "operator"
	RoleViewer   Role = "viewer"
)

type MetricRange string

const (
	MetricRange1h  MetricRange = "1h"
	MetricRange24h MetricRange = "24h"
	MetricRange7d  MetricRange = "7d"
	MetricRange30d MetricRange = "30d"
)

// The closed sets Docker reports, as stored in apps.state and apps.health.
type AppState string

const (
	AppStateRunning    AppState = "running"
	AppStateExited     AppState = "exited"
	AppStatePaused     AppState = "paused"
	AppStateCreated    AppState = "created"
	AppStateRestarting AppState = "restarting"
	AppStateDead       AppState = "dead"
)

type AppHealth string

const (
	AppHealthHealthy   AppHealth = "healthy"
	AppHealthUnhealthy AppHealth = "unhealthy"
	AppHealthStarting  AppHealth = "starting"
	AppHealthNone      AppHealth = "none"
)

type HostMetricsSummary struct {
	CPUPct      *float64 `json:"cpuPct"`
	MemUsed     *uint64  `json:"memUsed"`
	MemTotal    *uint64  `json:"memTotal"`
	MemPct      *float64 `json:"memPct"`
	DiskPct     *float64 `json:"diskPct"`
	UptimeSec   *uint64  `json:"uptimeSec"`
	Unavailable []string `json:"unavailable"`
}

type HostSummary struct {
	ID         string              `json:"id"`
	Name       string              `json:"name"`
	Kind       HostKind            `json:"kind"`
	Status     HostStatus          `json:"status"`
	LastSeenAt *int64              `json:"lastSeenAt"`
	Metrics    *HostMetricsSummary `json:"metrics"`
}

type HostDetail struct {
	ID             string            `json:"id"`
	Name           string            `json:"name"`
	Kind           HostKind          `json:"kind"`
	Status         HostStatus        `json:"status"`
	OSName         *string           `json:"osName"`
	OSVersion      *string           `json:"osVersion"`
	Kernel         *string           `json:"kernel"`
	Arch           *string           `json:"arch"`
	CPUModel       *string           `json:"cpuModel"`
	CPUCores       *int              `json:"cpuCores"`
	MemTotal       *uint64           `json:"memTotal"`
	DockerVersion  *string           `json:"dockerVersion"`
	ComposeVersion *string           `json:"composeVersion"`
	Labels         map[string]string `json:"labels"`
	Maintenance    bool              `json:"maintenance"`
	LastSeenAt     *int64            `json:"lastSeenAt"`
}

type DiskPoint struct {
	Mount string  `json:"mount"`
	Total uint64  `json:"total"`
	Used  uint64  `json:"used"`
	Pct   float64 `json:"pct"`
}

type MetricPoint struct {
	TS        int64       `json:"ts"`
	CPUPct    *float64    `json:"cpuPct"`
	MemUsed   *uint64     `json:"memUsed"`
	MemTotal  *uint64     `json:"memTotal"`
	MemPct    *float64    `json:"memPct"`
	SwapUsed  *uint64     `json:"swapUsed"`
	SwapTotal *uint64     `json:"swapTotal"`
	NetRxBps  *uint64     `json:"netRxBps"`
	NetTxBps  *uint64     `json:"netTxBps"`
	UptimeSec *uint64     `json:"uptimeSec"`
	TempC     *float64    `json:"tempC"`
	Disk      []DiskPoint `json:"disk"`
}

type MetricSeries struct {
	Range  MetricRange   `json:"range"`
	Step   int64         `json:"step"`
	Points []MetricPoint `json:"points"`
}

type HostNow struct {
	HostID     string        `json:"hostId"`
	Status     HostStatus    `json:"status"`
	LastSeenAt *int64        `json:"lastSeenAt"`
	Stale      bool          `json:"stale"`
	Sample     *MetricSample `json:"sample"`
}

type SetupStatus struct {
	NeedsAdmin bool   `json:"needsAdmin"`
	Version    string `json:"version"`
}

type ChangePasswordRequest struct {
	CurrentPassword string `json:"currentPassword"`
	NewPassword     string `json:"newPassword"`
}

type LoginRequest struct {
	Email    string `json:"email"`
	Password string `json:"password"`
}

type SetupAdminRequest struct {
	Email    string `json:"email"`
	Name     string `json:"name"`
	Password string `json:"password"`
}

type User struct {
	ID    string `json:"id"`
	Email string `json:"email"`
	Name  string `json:"name"`
	Role  Role   `json:"role"`
}

type Permissions struct {
	CanOperate bool `json:"canOperate"`
	CanAdmin   bool `json:"canAdmin"`
}

type AuthMe struct {
	User        User        `json:"user"`
	Permissions Permissions `json:"permissions"`
}

type AuthResult struct {
	User User `json:"user"`
}

type Health struct {
	Status  string       `json:"status"`
	Version string       `json:"version"`
	Checks  HealthChecks `json:"checks"`
}

type HealthChecks struct {
	DB     string `json:"db"`
	Docker string `json:"docker"`
	Agents string `json:"agents"`
}

type VersionResponse struct {
	Core          string `json:"core"`
	AgentProtocol int    `json:"agentProtocol"`
	Web           string `json:"web"`
}

type AppPort struct {
	PrivatePort int    `json:"privatePort"`
	PublicPort  *int   `json:"publicPort"`
	Type        string `json:"type"`
}

type AppLimits struct {
	NanoCPUs   *uint64 `json:"nanoCpus"`
	Memory     *uint64 `json:"memory"`
	MemorySwap *uint64 `json:"memorySwap"`
	PidsLimit  *int64  `json:"pidsLimit"`
}

type AppStatsNow struct {
	TS          int64   `json:"ts"`
	CPUPct      float64 `json:"cpuPct"`
	MemUsed     uint64  `json:"memUsed"`
	MemLimit    *uint64 `json:"memLimit"`
	NetRxBps    float64 `json:"netRxBps"`
	NetTxBps    float64 `json:"netTxBps"`
	BlkReadBps  float64 `json:"blkReadBps"`
	BlkWriteBps float64 `json:"blkWriteBps"`
}

type AppStatsSummary struct {
	CPUPct   float64 `json:"cpuPct"`
	MemUsed  uint64  `json:"memUsed"`
	MemLimit *uint64 `json:"memLimit"`
}

type AppSummary struct {
	ID             string           `json:"id"`
	HostID         string           `json:"hostId"`
	Name           string           `json:"name"`
	DisplayName    *string          `json:"displayName"`
	Image          string           `json:"image"`
	ImageDigest    *string          `json:"imageDigest"`
	State          AppState         `json:"state"`
	Health         AppHealth        `json:"health"`
	ExitCode       *int             `json:"exitCode"`
	Ports          []AppPort        `json:"ports"`
	StackID        *string          `json:"stackId"`
	StackName      *string          `json:"stackName"`
	StackManaged   *bool            `json:"stackManaged"`
	ComposeService *string          `json:"composeService"`
	Limits         AppLimits        `json:"limits"`
	CreatedAt      *int64           `json:"createdAt"`
	StartedAt      *int64           `json:"startedAt"`
	UpdatedAt      int64            `json:"updatedAt"`
	Stats          *AppStatsSummary `json:"stats,omitempty"`
}

type AppEnv struct {
	Key      string `json:"key"`
	Value    string `json:"value"`
	Redacted bool   `json:"redacted"`
}

type AppMount struct {
	Type        string `json:"type"`
	Source      string `json:"source"`
	Destination string `json:"destination"`
	ReadOnly    bool   `json:"readOnly"`
}

type AppDetail struct {
	AppSummary
	Env    []AppEnv   `json:"env"`
	Mounts []AppMount `json:"mounts"`
}

type PairingRequest struct {
	TTLSeconds *int    `json:"ttlSeconds,omitempty"`
	Name       *string `json:"name,omitempty"`
}

type PairingResponse struct {
	Token          string `json:"token"`
	InstallCommand string `json:"installCommand"`
	ExpiresAt      int64  `json:"expiresAt"`
}

type UpdateHostRequest struct {
	Name   *string            `json:"name,omitempty"`
	Labels *map[string]string `json:"labels,omitempty"`
}

type AppActionRequest struct {
	TimeoutSeconds *int `json:"timeoutSeconds,omitempty"`
}

type AppActionResponse struct {
	ID     string    `json:"id"`
	State  AppState  `json:"state"`
	Health AppHealth `json:"health"`
}

type AppLogLine struct {
	Stream string `json:"stream"`
	Text   string `json:"text"`
}

type AppLogs struct {
	Lines []AppLogLine `json:"lines"`
}

type AppStatsPoint struct {
	TS         int64   `json:"ts"`
	CPUPctAvg  float64 `json:"cpuPctAvg"`
	CPUPctMax  float64 `json:"cpuPctMax"`
	MemUsedAvg float64 `json:"memUsedAvg"`
	MemUsedMax float64 `json:"memUsedMax"`
}

type AppStats struct {
	Range   MetricRange     `json:"range"`
	Step    int64           `json:"step"`
	Current *AppStatsNow    `json:"current"`
	Points  []AppStatsPoint `json:"points"`
}

type StackSource string

const (
	StackSourceSett     StackSource = "sett"
	StackSourceImported StackSource = "imported"
	StackSourceTemplate StackSource = "template"
)

type StackService struct {
	Name  string    `json:"name"`
	AppID *string   `json:"appId"`
	State *AppState `json:"state"`
	Image *string   `json:"image"`
}

type StackSummary struct {
	ID          string      `json:"id"`
	HostID      string      `json:"hostId"`
	Name        string      `json:"name"`
	Path        string      `json:"path"`
	ComposeFile string      `json:"composeFile"`
	Source      StackSource `json:"source"`
	Managed     bool        `json:"managed"`
	// False for an imported stack until it is adopted; the editor is read-only.
	Editable  bool           `json:"editable"`
	Services  []StackService `json:"services"`
	Running   int            `json:"running"`
	Total     int            `json:"total"`
	CreatedAt int64          `json:"createdAt"`
	UpdatedAt int64          `json:"updatedAt"`
}

type StackDetail struct {
	StackSummary
	Compose string `json:"compose"`
	// .env text with values masked as dots; null when there is no env file.
	Env *string `json:"env"`
}

type CreateStackRequest struct {
	Name    string  `json:"name"`
	Compose string  `json:"compose"`
	Env     *string `json:"env,omitempty"`
	Start   *bool   `json:"start,omitempty"`
}

type UpdateStackRequest struct {
	Compose *string `json:"compose,omitempty"`
	Env     *string `json:"env,omitempty"`
}

type StackConfirmRequest struct {
	Confirm bool `json:"confirm"`
}

type StackDeleteRequest struct {
	Confirm     bool `json:"confirm"`
	DeleteFiles bool `json:"deleteFiles"`
	// EraseFiles removes the whole stack folder, data included.
	EraseFiles bool `json:"eraseFiles,omitempty"`
}

type StackActionResponse struct {
	JobID string `json:"jobId"`
}

type CreateStackResponse struct {
	Stack StackDetail `json:"stack"`
	JobID *string     `json:"jobId"`
}

type StackLogLine struct {
	Service string `json:"service"`
	Stream  string `json:"stream"`
	Text    string `json:"text"`
}

type StackLogs struct {
	Lines []StackLogLine `json:"lines"`
}

type JobState string

const (
	JobStateRunning JobState = "running"
	JobStateDone    JobState = "done"
	JobStateFailed  JobState = "failed"
)

type Job struct {
	ID        string         `json:"id"`
	Kind      string         `json:"kind"`
	State     JobState       `json:"state"`
	Progress  float64        `json:"progress"`
	Log       []string       `json:"log"`
	Result    map[string]any `json:"result"`
	Error     *string        `json:"error"`
	CreatedAt int64          `json:"createdAt"`
	UpdatedAt int64          `json:"updatedAt"`
}

// One port bound on the host, as net.ports reports it.
type PortUse struct {
	Port  int    `json:"port"`
	Proto string `json:"proto"`
}
