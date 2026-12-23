package wire

// Game servers on the wire. The browser never sends an absolute path or a
// compose file: it names a template, answers, limits, and paths relative to
// the game's data folder.

type GameConsoleMode string

const (
	GameConsoleStdin GameConsoleMode = "stdin"
	GameConsoleRcon  GameConsoleMode = "rcon"
	GameConsoleREST  GameConsoleMode = "rest"
	GameConsoleLog   GameConsoleMode = "log"
)

type RconTransport string

const (
	RconTransportSocket RconTransport = "socket"
	RconTransportExec   RconTransport = "exec"
)

type GameState string

const (
	GameStateRunning  GameState = "running"
	GameStateStarting GameState = "starting"
	GameStateStopping GameState = "stopping"
	GameStateStopped  GameState = "stopped"
	GameStateUnknown  GameState = "unknown"
)

type GameLimits struct {
	CPUs     float64 `json:"cpus"`
	MemoryMb int     `json:"memoryMb"`
}

type TemplateAnswer struct {
	Key       string         `json:"key"`
	Type      string         `json:"type"` // text, number, boolean, select, timezone
	Label     string         `json:"label"`
	Default   any            `json:"default"`
	MinLength *int           `json:"minLength,omitempty"`
	MaxLength *int           `json:"maxLength,omitempty"`
	Min       *float64       `json:"min,omitempty"`
	Max       *float64       `json:"max,omitempty"`
	Options   []AnswerOption `json:"options,omitempty"`
}

type AnswerOption struct {
	Value string `json:"value"`
	Label string `json:"label"`
}

type TemplatePort struct {
	Name      string `json:"name"`
	Container int    `json:"container"`
	Protocol  string `json:"protocol"`
	Required  *bool  `json:"required,omitempty"`
	Label     string `json:"label"`
}

type ConfigFile struct {
	Path            string `json:"path"`
	Format          string `json:"format"` // properties, json, yaml, toml, ini, conf, text
	RestartRequired bool   `json:"restartRequired"`
}

type TemplateMemory struct {
	MinMb          int `json:"minMb"`
	DefaultMb      int `json:"defaultMb"`
	RecommendedMb  int `json:"recommendedMb"`
	HeapOverheadMb int `json:"heapOverheadMb"`
}

type TemplateSummary struct {
	ID                string           `json:"id"`
	Name              string           `json:"name"`
	Blurb             string           `json:"blurb"`
	Vendor            string           `json:"vendor"`
	DocsURL           string           `json:"docsUrl"`
	Icon              string           `json:"icon"`
	Image             string           `json:"image"`
	Memory            TemplateMemory   `json:"memory"`
	Ports             []TemplatePort   `json:"ports"`
	Answers           []TemplateAnswer `json:"answers"`
	ConfigFiles       []ConfigFile     `json:"configFiles"`
	Notes             []string         `json:"notes"`
	FirstStartSeconds int              `json:"firstStartSeconds"`
	ConsoleMode       string           `json:"consoleMode"`
	Install           string           `json:"install"` // auto, manual
}

type PlayerCount struct {
	Online        *int     `json:"online"`
	Max           *int     `json:"max"`
	Names         []string `json:"names"`
	Estimated     bool     `json:"estimated,omitempty"`
	UnknownReason string   `json:"unknownReason,omitempty"`
}

type GameUsage struct {
	CPUPct   *float64 `json:"cpuPct"`
	MemUsed  *uint64  `json:"memUsed"`
	MemLimit *uint64  `json:"memLimit"`
}

type GameSummary struct {
	ID          string          `json:"id"`
	HostID      string          `json:"hostId"`
	StackID     string          `json:"stackId"`
	TemplateID  string          `json:"templateId"`
	Name        string          `json:"name"`
	Icon        string          `json:"icon"`
	State       GameState       `json:"state"`
	AppState    *string         `json:"appState"`
	ConsoleMode GameConsoleMode `json:"consoleMode"`
	GamePort    *int            `json:"gamePort"`
	Limits      GameLimits      `json:"limits"`
	Players     *PlayerCount    `json:"players"`
	Usage       *GameUsage      `json:"usage"`
	StartedAt   *int64          `json:"startedAt"`
}

type GamePort struct {
	Name      string `json:"name"`
	Container int    `json:"container"`
	Protocol  string `json:"protocol"`
	Host      *int   `json:"host"`
}

type BackupSummary struct {
	ID        string `json:"id"`
	Bytes     int64  `json:"bytes"`
	Reason    string `json:"reason"`
	CreatedAt int64  `json:"createdAt"`
}

type GameDetail struct {
	GameSummary
	DataTarget  string          `json:"dataTarget"`
	Settings    map[string]any  `json:"settings"`
	ConfigFiles []ConfigFile    `json:"configFiles"`
	Ports       []GamePort      `json:"ports"`
	Backups     []BackupSummary `json:"backups"`
	AutoBackup  bool            `json:"autoBackup"`
	BackupKeep  int             `json:"backupKeep"`
	BackupHour  int             `json:"backupHour"`
}

type CreateGameRequest struct {
	TemplateID   string         `json:"templateId"`
	DisplayName  string         `json:"displayName"`
	EULAAccepted bool           `json:"eulaAccepted"`
	Answers      map[string]any `json:"answers,omitempty"`
	Limits       GameLimits     `json:"limits"`
	GamePort     *int           `json:"gamePort,omitempty"`
}

type CreateGameResponse struct {
	GameID  string    `json:"gameId"`
	StackID string    `json:"stackId"`
	State   GameState `json:"state"`
	JobID   *string   `json:"jobId"`
}

type UpdateGameLimitsRequest struct {
	Limits         GameLimits `json:"limits"`
	ConfirmRunning *bool      `json:"confirmRunning,omitempty"`
}

type GameCommandRequest struct {
	Command string `json:"command"`
}

type GameCommandResponse struct {
	Output *string `json:"output"`
}

type GameActionResponse struct {
	JobID string `json:"jobId"`
}

type DeleteGameRequest struct {
	Confirm     bool   `json:"confirm"`
	ConfirmText string `json:"confirmText"`
	DeleteData  bool   `json:"deleteData"`
	// EraseData destroys the world and the game's backup archives instead of
	// moving the data aside. It is the one irreversible choice in the product.
	EraseData bool `json:"eraseData,omitempty"`
}

type FileEntry struct {
	Name  string `json:"name"`
	Type  string `json:"type"` // file, dir, symlink, other
	Size  int64  `json:"size"`
	Mtime int64  `json:"mtime"`
}

type FileList struct {
	Path    string      `json:"path"`
	Entries []FileEntry `json:"entries"`
}

type FileContent struct {
	Path      string `json:"path"`
	Content   string `json:"content"`
	Encoding  string `json:"encoding"` // utf8, base64
	Truncated bool   `json:"truncated"`
	Binary    bool   `json:"binary"`
	Size      int64  `json:"size"`
}

type WriteFileRequest struct {
	Path         string `json:"path"`
	Content      string `json:"content"`
	CreateBackup *bool  `json:"createBackup,omitempty"`
}

type FileOpRequest struct {
	Op   string `json:"op"` // mkdir, rename, delete, zip, unzip
	Path string `json:"path"`
	To   string `json:"to,omitempty"`
}

type GameConfig struct {
	Path            string `json:"path"`
	Format          string `json:"format"`
	RestartRequired bool   `json:"restartRequired"`
	// The parsed document: a list of entries so order and comments survive.
	Document  any    `json:"document"`
	Raw       string `json:"raw"`
	Truncated bool   `json:"truncated"`
}

// Edit named settings only: the agent keeps every other line as it was.
type UpdateGameConfigRequest struct {
	Path   string            `json:"path"`
	Values map[string]string `json:"values"`
}

type CreateBackupResponse struct {
	Backup BackupSummary `json:"backup"`
}

type RestoreBackupRequest struct {
	Confirm bool `json:"confirm"`
}

type RestoreBackupResponse struct {
	JobID            string  `json:"jobId"`
	PreviousDataPath *string `json:"previousDataPath"`
}

type BackupSettingsRequest struct {
	AutoBackup *bool `json:"autoBackup,omitempty"`
	BackupKeep *int  `json:"backupKeep,omitempty"`
	BackupHour *int  `json:"backupHour,omitempty"`
}

// Console replies are merged into the log feed with this prefix (docs/04).
const ConsoleReplyPrefix = "› "

// What the page sends to a gamelog stream: a command, or closing the pane.
type GameConsoleClientFrame struct {
	T string `json:"t"` // command, close
	D string `json:"d,omitempty"`
}

// What a gamelog stream sends back: one reply (or refusal) per command.
type GameConsoleServerFrame struct {
	T       string `json:"t"` // out, error
	D       string `json:"d,omitempty"`
	Code    string `json:"code,omitempty"`
	Message string `json:"message,omitempty"`
}
