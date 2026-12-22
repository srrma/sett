package wire

// The operations half of Hearth: uptime monitors, alert rules over metrics,
// notification channels and image update checks.

type MonitorKind string

const (
	MonitorHTTP   MonitorKind = "http"
	MonitorTCP    MonitorKind = "tcp"
	MonitorPing   MonitorKind = "ping"
	MonitorDocker MonitorKind = "docker"
)

type MonitorStatus string

const (
	MonitorUp      MonitorStatus = "up"
	MonitorDown    MonitorStatus = "down"
	MonitorUnknown MonitorStatus = "unknown"
)

type AlertLevel string

const (
	AlertInfo     AlertLevel = "info"
	AlertWarning  AlertLevel = "warning"
	AlertCritical AlertLevel = "critical"
)

type AlertMetric string

const (
	AlertCPUPct  AlertMetric = "cpu_pct"
	AlertMemPct  AlertMetric = "mem_pct"
	AlertSwapPct AlertMetric = "swap_pct"
	AlertDiskPct AlertMetric = "disk_pct"
	AlertTempC   AlertMetric = "temp_c"
	AlertOffline AlertMetric = "offline"
)

type NotificationKind string

const (
	NotifyNtfy     NotificationKind = "ntfy"
	NotifyDiscord  NotificationKind = "discord"
	NotifySlack    NotificationKind = "slack"
	NotifySMTP     NotificationKind = "smtp"
	NotifyWebhook  NotificationKind = "webhook"
	NotifyApprise  NotificationKind = "apprise"
	NotifyTelegram NotificationKind = "telegram"
)

type Monitor struct {
	ID            string        `json:"id"`
	HostID        string        `json:"hostId"`
	Name          string        `json:"name"`
	Kind          MonitorKind   `json:"kind"`
	Target        string        `json:"target"`
	IntervalS     int           `json:"intervalS"`
	Retries       int           `json:"retries"`
	TimeoutMs     int           `json:"timeoutMs"`
	Enabled       bool          `json:"enabled"`
	Status        MonitorStatus `json:"status"`
	LatencyMs     *int64        `json:"latencyMs"`
	LastCheckedAt *int64        `json:"lastCheckedAt"`
	LastError     *string       `json:"lastError"`
	CreatedAt     int64         `json:"createdAt"`
}

type CreateMonitorRequest struct {
	Name      string      `json:"name"`
	Kind      MonitorKind `json:"kind"`
	Target    string      `json:"target"`
	IntervalS *int        `json:"intervalS,omitempty"`
	Retries   *int        `json:"retries,omitempty"`
	TimeoutMs *int        `json:"timeoutMs,omitempty"`
}

type UpdateMonitorRequest struct {
	Name      *string      `json:"name,omitempty"`
	Kind      *MonitorKind `json:"kind,omitempty"`
	Target    *string      `json:"target,omitempty"`
	IntervalS *int         `json:"intervalS,omitempty"`
	Retries   *int         `json:"retries,omitempty"`
	TimeoutMs *int         `json:"timeoutMs,omitempty"`
	Enabled   *bool        `json:"enabled,omitempty"`
}

type MonitorEvent struct {
	ID        string        `json:"id"`
	MonitorID string        `json:"monitorId"`
	TS        int64         `json:"ts"`
	Status    MonitorStatus `json:"status"`
	LatencyMs *int64        `json:"latencyMs"`
	Message   *string       `json:"message"`
}

type AlertRule struct {
	ID         string      `json:"id"`
	Metric     AlertMetric `json:"metric"`
	Comparison string      `json:"comparison"` // gt, lt
	Threshold  float64     `json:"threshold"`
	ForS       int         `json:"forS"`
	Level      AlertLevel  `json:"level"`
	Enabled    bool        `json:"enabled"`
	Builtin    bool        `json:"builtin"`
}

type AlertRuleRequest struct {
	Metric     AlertMetric `json:"metric"`
	Comparison *string     `json:"comparison,omitempty"`
	Threshold  float64     `json:"threshold"`
	ForS       *int        `json:"forS,omitempty"`
	Level      *AlertLevel `json:"level,omitempty"`
	Enabled    *bool       `json:"enabled,omitempty"`
}

type ActiveAlert struct {
	RuleID    string      `json:"ruleId"`
	HostID    string      `json:"hostId"`
	Metric    AlertMetric `json:"metric"`
	Threshold float64     `json:"threshold"`
	Level     AlertLevel  `json:"level"`
	Status    string      `json:"status"` // pending, firing
	Since     int64       `json:"since"`
	Value     *float64    `json:"value"`
}

// A channel as the page sees it: secrets are dots, never the stored value.
type Notification struct {
	ID        string            `json:"id"`
	Name      string            `json:"name"`
	Kind      NotificationKind  `json:"kind"`
	Enabled   bool              `json:"enabled"`
	Config    map[string]string `json:"config"`
	CreatedAt int64             `json:"createdAt"`
}

type CreateNotificationRequest struct {
	Name    string            `json:"name"`
	Kind    NotificationKind  `json:"kind"`
	Config  map[string]string `json:"config"`
	Enabled *bool             `json:"enabled,omitempty"`
}

type UpdateNotificationRequest struct {
	Name    *string            `json:"name,omitempty"`
	Config  *map[string]string `json:"config,omitempty"`
	Enabled *bool              `json:"enabled,omitempty"`
}

type NotificationDelivery struct {
	ProviderID   string  `json:"providerId"`
	ProviderName string  `json:"providerName"`
	OK           bool    `json:"ok"`
	Attempts     int     `json:"attempts"`
	Error        *string `json:"error"`
}

type ImageCheck struct {
	StackID         string  `json:"stackId"`
	Service         string  `json:"service"`
	Image           string  `json:"image"`
	UpdateAvailable bool    `json:"updateAvailable"`
	Pinned          bool    `json:"pinned"`
	Note            *string `json:"note"`
	CheckedAt       int64   `json:"checkedAt"`
}

type ImageCheckResponse struct {
	Images []ImageCheck `json:"images"`
}

type Rollback struct {
	ID              string `json:"id"`
	StackID         string `json:"stackId"`
	Service         string `json:"service"`
	Image           string `json:"image"`
	PreviousImageID string `json:"previousImageId"`
	CreatedAt       int64  `json:"createdAt"`
	ExpiresAt       int64  `json:"expiresAt"`
}

type EventEntry struct {
	ID     string         `json:"id"`
	TS     int64          `json:"ts"`
	Action string         `json:"action"`
	Target *string        `json:"target"`
	Detail map[string]any `json:"detail"`
	IP     *string        `json:"ip"`
}

type EventsResponse struct {
	Events []EventEntry `json:"events"`
	Next   *int         `json:"next"`
}

// The shape every provider sends, so five adapters share one template.
type NotificationMessage struct {
	Level AlertLevel `json:"level"`
	Title string     `json:"title"`
	Body  string     `json:"body"`
	Link  string     `json:"link,omitempty"`
}
