package core

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/srrma/sett/internal/agent/games"
	"github.com/srrma/sett/internal/gametemplates"
	"github.com/srrma/sett/internal/ids"
	"github.com/srrma/sett/internal/security"
	"github.com/srrma/sett/internal/wire"
)

type GameMeta struct {
	UserID *string
	IP     *string
}

type GameInvalid struct {
	Message string
	Detail  string
}

func (e *GameInvalid) Error() string { return e.Message }

type GameNotFound struct{}

func (e *GameNotFound) Error() string { return "That game is not here. It may have been deleted." }

type GameBusy struct{}

func (e *GameBusy) Error() string { return "That game is doing something else. Wait for it to finish." }

// GameRateLimited is the documented per-minute ceiling on console commands.
type GameRateLimited struct{ RetryAfterSeconds int }

func (e *GameRateLimited) Error() string { return "Too many changes at once. Wait a moment." }

// GameConsoleReadOnly is a log-only console: the game has no way to take input.
type GameConsoleReadOnly struct{}

func (e *GameConsoleReadOnly) Error() string {
	return "This game's console is read-only: it has no way to take commands."
}

// GameConsoleUnavailable: the server is running but its console did not answer
// (still starting, or wedged).
type GameConsoleUnavailable struct{ Message string }

func (e *GameConsoleUnavailable) Error() string {
	if e.Message == "" {
		return "The game did not answer its console. It may still be starting."
	}
	return e.Message
}

type gameRow struct {
	ID            string
	HostID        string
	StackID       string
	AppID         *string
	TemplateID    string
	DisplayName   string
	ConsoleMode   string
	RconTransport *string
	RconHost      *string
	RconPort      *int
	RconSecret    *string
	DataTarget    string
	GamePort      *int
	QueryPort     *int
	LimitsJSON    *string
	Settings      string
	AutoBackup    bool
	BackupKeep    int
	BackupHour    int
	CreatedAt     int64
}

const gameColumns = `id, host_id, stack_id, app_id, template_id, display_name, console_mode,
	rcon_transport, rcon_host, rcon_port, rcon_secret, data_target, game_port, query_port,
	limits_json, settings, auto_backup, backup_keep, backup_hour, created_at`

func scanGame(row rowScanner) (*gameRow, error) {
	var (
		game                                               gameRow
		appID, rconTransport, rconHost, rconSecret, limits sql.NullString
		rconPort, gamePort, queryPort                      sql.NullInt64
		autoBackup                                         int
	)
	err := row.Scan(&game.ID, &game.HostID, &game.StackID, &appID, &game.TemplateID,
		&game.DisplayName, &game.ConsoleMode, &rconTransport, &rconHost, &rconPort,
		&rconSecret, &game.DataTarget, &gamePort, &queryPort, &limits, &game.Settings,
		&autoBackup, &game.BackupKeep, &game.BackupHour, &game.CreatedAt)
	if err != nil {
		return nil, err
	}
	game.AppID = strPtr(appID)
	game.RconTransport = strPtr(rconTransport)
	game.RconHost = strPtr(rconHost)
	game.RconSecret = strPtr(rconSecret)
	game.LimitsJSON = strPtr(limits)
	game.RconPort = intPtr(rconPort)
	game.GamePort = intPtr(gamePort)
	game.QueryPort = intPtr(queryPort)
	game.AutoBackup = autoBackup == 1
	return &game, nil
}

type backupRow struct {
	ID        string
	GameID    string
	Path      string
	Bytes     int64
	Reason    string
	CreatedAt int64
}

const backupColumns = `id, game_id, path, bytes, reason, created_at`

func scanBackup(row rowScanner) (*backupRow, error) {
	var backup backupRow
	if err := row.Scan(&backup.ID, &backup.GameID, &backup.Path, &backup.Bytes, &backup.Reason, &backup.CreatedAt); err != nil {
		return nil, err
	}
	return &backup, nil
}

const (
	playerCacheMs     = 30_000
	capacityTTL       = 60_000
	commandsPerMinute = 60
)

type GameService struct {
	db        DB
	secretKey []byte
	templates map[string]*gametemplates.Template
	ordered   []*gametemplates.Template
	stacks    *StackService
	stacksDir string
	dataDir   string
	agent     AgentClient
	hostID    string
	events    *EventBus
	now       func() int64
	limiter   *security.WindowLimiter

	mu          sync.Mutex
	busy        map[string]bool
	playerCache map[string]cachedPlayers
	capacity    *cachedCapacity
}

type cachedPlayers struct {
	At    int64
	Value wire.PlayerCount
}

type cachedCapacity struct {
	Value *gametemplates.HostCapacity
	At    int64
}

func NewGameService(db DB, secretKey []byte, templates []*gametemplates.Template, stacks *StackService, stacksDir, dataDir string, agent AgentClient, hostID string, events *EventBus, commandLimit int) *GameService {
	byID := map[string]*gametemplates.Template{}
	for _, template := range templates {
		byID[template.ID] = template
	}
	if commandLimit == 0 {
		commandLimit = commandsPerMinute
	}
	return &GameService{
		db: db, secretKey: secretKey, templates: byID, ordered: templates, stacks: stacks,
		stacksDir: stacksDir, dataDir: dataDir, agent: agent, hostID: hostID, events: events,
		now: defaultNowMs, limiter: security.NewWindowLimiter(commandLimit, time.Minute, nil),
		busy: map[string]bool{}, playerCache: map[string]cachedPlayers{},
	}
}

func (s *GameService) Templates() []gametemplates.Summary {
	out := make([]gametemplates.Summary, 0, len(s.ordered))
	for _, template := range s.ordered {
		summary, _ := template.Summary()
		out = append(out, summary)
	}
	return out
}

func (s *GameService) templateOf(id string) (*gametemplates.Template, error) {
	template := s.templates[id]
	if template == nil {
		return nil, &GameInvalid{Message: "The game \"" + id + "\" is not offered here any more."}
	}
	return template, nil
}

func (s *GameService) row(id string) (*gameRow, error) {
	row := s.db.QueryRow(`SELECT `+gameColumns+` FROM games WHERE id = ?`, id)
	game, err := scanGame(row)
	if err == sql.ErrNoRows || game == nil {
		return nil, &GameNotFound{}
	}
	return game, err
}

func (s *GameService) stackOf(game *gameRow) (*stackRow, error) {
	row := s.db.QueryRow(`SELECT id, host_id, name, path, compose_file, env_file, source, managed, created_at, updated_at FROM stacks WHERE id = ?`, game.StackID)
	stack, err := scanStack(row)
	if err == sql.ErrNoRows || stack == nil {
		return nil, &GameInvalid{Message: "The folder for this game is missing."}
	}
	return stack, err
}

func (s *GameService) limitsOf(game *gameRow) gametemplates.Limits {
	if game.LimitsJSON != nil {
		var parsed gametemplates.Limits
		if err := json.Unmarshal([]byte(*game.LimitsJSON), &parsed); err == nil && parsed.CPUs > 0 && parsed.MemoryMb > 0 {
			return parsed
		}
	}
	memory := 1024
	if template, err := s.templateOf(game.TemplateID); err == nil {
		memory = template.Memory.DefaultMb
	}
	return gametemplates.Limits{CPUs: 1, MemoryMb: memory}
}

func (s *GameService) settingsOf(game *gameRow) gametemplates.Answers {
	answers := gametemplates.Answers{}
	if err := json.Unmarshal([]byte(game.Settings), &answers); err != nil {
		return gametemplates.Answers{}
	}
	return answers
}

type gameContainer struct {
	ID        string
	State     string
	StartedAt *int64
}

// containerFor is the container compose created for this game's stack.
func (s *GameService) containerFor(game *gameRow) *gameContainer {
	stack, err := s.stackOf(game)
	if err != nil {
		return nil
	}
	expected := "sett-" + stack.Name
	var container gameContainer
	var startedAt sql.NullInt64
	err = s.db.QueryRow(
		`SELECT id, state, started_at FROM apps WHERE stack_id = ? AND name = ?`,
		stack.ID, expected,
	).Scan(&container.ID, &container.State, &startedAt)
	if err != nil {
		return nil
	}
	container.StartedAt = i64Ptr(startedAt)
	return &container
}

func (s *GameService) stateOf(game *gameRow) wire.GameState {
	container := s.containerFor(game)
	if container == nil {
		return wire.GameStateStopped
	}
	switch wire.AppState(container.State) {
	case wire.AppStateRunning:
		return wire.GameStateRunning
	case wire.AppStateRestarting:
		return wire.GameStateStarting
	default:
		return wire.GameStateStopped
	}
}

func (s *GameService) summaryOf(game *gameRow) wire.GameSummary {
	template, _ := s.templateOf(game.TemplateID)
	icon := ""
	if template != nil {
		icon = template.Icon
	}
	container := s.containerFor(game)
	var appState *string
	var startedAt *int64
	if container != nil {
		appState = &container.State
		startedAt = container.StartedAt
	}
	s.mu.Lock()
	players := s.playerCache[game.ID]
	s.mu.Unlock()
	var playerValue *wire.PlayerCount
	if players.Value.Online != nil || players.Value.Names != nil || players.Value.UnknownReason != "" {
		value := players.Value
		playerValue = &value
	}
	return wire.GameSummary{
		ID: game.ID, HostID: game.HostID, StackID: game.StackID, TemplateID: game.TemplateID,
		Name: game.DisplayName, Icon: icon, State: s.stateOf(game), AppState: appState,
		ConsoleMode: wire.GameConsoleMode(game.ConsoleMode), GamePort: game.GamePort,
		Limits: toWireLimits(s.limitsOf(game)), Players: playerValue, StartedAt: startedAt,
	}
}

func toWireLimits(limits gametemplates.Limits) wire.GameLimits {
	return wire.GameLimits{CPUs: limits.CPUs, MemoryMb: limits.MemoryMb}
}

// rconTarget: RCON reaches the game through a loopback-only published port,
// never a port on the LAN and never the container's bridge IP (which core
// cannot know from another machine). The password is decrypted per request.
func (s *GameService) rconTarget(game *gameRow) (games.RconTarget, error) {
	template, err := s.templateOf(game.TemplateID)
	if err != nil {
		return games.RconTarget{}, err
	}
	if template.Console.Transport == "exec" {
		container := s.containerFor(game)
		if container == nil {
			return games.RconTarget{}, &GameInvalid{Message: "Start the server before using the console."}
		}
		args := template.Console.Exec
		if len(args) == 0 {
			args = []string{"rcon"}
		}
		return games.RconTarget{Transport: "exec", ContainerID: container.ID, Args: args}, nil
	}
	if game.RconSecret == nil || game.RconPort == nil {
		return games.RconTarget{}, &GameInvalid{Message: "This game has no console configured."}
	}
	password, err := security.DecryptSecret(s.secretKey, *game.RconSecret)
	if err != nil {
		return games.RconTarget{}, &GameInvalid{Message: "Sett cannot read the console password for this server: it was saved under a different secret key. The server still runs; only its console is closed."}
	}
	host := "127.0.0.1"
	if game.RconHost != nil {
		host = *game.RconHost
	}
	return games.RconTarget{Transport: "socket", Host: host, Port: *game.RconPort, Password: password}, nil
}

func (s *GameService) StackForGame(gameID string) *stackRow {
	var stackID string
	if err := s.db.QueryRow(`SELECT stack_id FROM games WHERE id = ?`, gameID).Scan(&stackID); err != nil {
		return nil
	}
	row := s.db.QueryRow(`SELECT id, host_id, name, path, compose_file, env_file, source, managed, created_at, updated_at FROM stacks WHERE id = ?`, stackID)
	stack, err := scanStack(row)
	if err != nil {
		return nil
	}
	return stack
}

func (s *GameService) rconTargetForGame(gameID string) (games.RconTarget, bool) {
	row := s.db.QueryRow(`SELECT `+gameColumns+` FROM games WHERE id = ?`, gameID)
	game, err := scanGame(row)
	if err != nil {
		return games.RconTarget{}, false
	}
	target, err := s.rconTarget(game)
	return target, err == nil
}

var nonSlug = regexp.MustCompile(`[^a-z0-9]+`)

func (s *GameService) uniqueSlug(displayName, templateID string) (string, error) {
	base := strings.Trim(nonSlug.ReplaceAllString(strings.ToLower(displayName), "-"), "-")
	if len(base) > 40 {
		base = base[:40]
	}
	if base == "" {
		base = templateID
	}
	slug := "game-" + base
	for suffix := 1; ; suffix++ {
		var one int
		err := s.db.QueryRow(`SELECT 1 FROM stacks WHERE name = ?`, slug).Scan(&one)
		taken := err == nil
		if !taken {
			if _, statErr := os.Stat(filepath.Join(s.stacksDir, slug)); statErr == nil {
				taken = true
			}
		}
		if !taken {
			return slug, nil
		}
		slug = "game-" + base + "-" + strconv.Itoa(suffix+1)
	}
}

func (s *GameService) runningContainer(game *gameRow) (*gameContainer, error) {
	container := s.containerFor(game)
	if container == nil || container.State != string(wire.AppStateRunning) {
		return nil, &GameInvalid{Message: "Start the server before using the console."}
	}
	return container, nil
}

func (s *GameService) withBusy(id string, run func() error) error {
	s.mu.Lock()
	if s.busy[id] {
		s.mu.Unlock()
		return &GameBusy{}
	}
	s.busy[id] = true
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.busy, id)
		s.mu.Unlock()
	}()
	return run()
}

var commandVerb = regexp.MustCompile(`\s+`)

// verbOf is the word after the prompt, and never what follows it: the audit
// log holds no arguments.
func verbOf(command string) string {
	verb := commandVerb.Split(strings.TrimSpace(command), 2)[0]
	if len(verb) > 40 {
		verb = verb[:40]
	}
	return verb
}

func (s *GameService) hostCapacity(ctx context.Context) *gametemplates.HostCapacity {
	s.mu.Lock()
	cached := s.capacity
	s.mu.Unlock()
	if cached != nil && s.now()-cached.At < capacityTTL {
		return cached.Value
	}
	var value *gametemplates.HostCapacity
	if info, err := s.agent.HostInfo(ctx); err == nil {
		value = &gametemplates.HostCapacity{Cores: info.Cores, MemTotal: info.MemTotal}
	}
	s.mu.Lock()
	s.capacity = &cachedCapacity{Value: value, At: s.now()}
	s.mu.Unlock()
	return value
}

func (s *GameService) List(ctx context.Context) ([]wire.GameSummary, error) {
	rows, err := s.db.Query(`SELECT `+gameColumns+` FROM games WHERE host_id = ?`, s.hostID)
	if err != nil {
		return nil, err
	}
	// Read every row first: summaryOf asks the database for the container, and
	// a second query on the one SQLite connection would wait for this cursor
	// to close - which happens only after the loop it is waiting in.
	var all []*gameRow
	for rows.Next() {
		game, err := scanGame(rows)
		if err != nil {
			rows.Close()
			return nil, err
		}
		all = append(all, game)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := []wire.GameSummary{}
	for _, game := range all {
		out = append(out, s.summaryOf(game))
	}
	return out, nil
}

func (s *GameService) Find(id string) (wire.GameSummary, error) {
	game, err := s.row(id)
	if err != nil {
		return wire.GameSummary{}, err
	}
	return s.summaryOf(game), nil
}

func (s *GameService) Detail(ctx context.Context, id string) (wire.GameDetail, error) {
	game, err := s.row(id)
	if err != nil {
		return wire.GameDetail{}, err
	}
	template, err := s.templateOf(game.TemplateID)
	if err != nil {
		return wire.GameDetail{}, err
	}
	gamePort := template.Ports[0].Container
	if game.GamePort != nil {
		gamePort = *game.GamePort
	}
	ports, err := gametemplates.HostPorts(template, gamePort)
	if err != nil {
		return wire.GameDetail{}, err
	}
	var usage *wire.GameUsage
	if container := s.containerFor(game); container != nil && container.State == string(wire.AppStateRunning) {
		if stat, err := s.agent.AppStats(ctx, container.ID); err == nil {
			usage = &wire.GameUsage{CPUPct: &stat.CPUPct, MemUsed: &stat.MemUsed, MemLimit: stat.MemLimit}
		}
	}
	detail := wire.GameDetail{
		GameSummary: s.summaryOf(game),
		DataTarget:  game.DataTarget,
		Settings:    map[string]any(s.settingsOf(game)),
		AutoBackup:  game.AutoBackup,
		BackupKeep:  game.BackupKeep,
		BackupHour:  game.BackupHour,
		Ports:       []wire.GamePort{},
		Backups:     []wire.BackupSummary{},
	}
	detail.Usage = usage
	if detail.Settings == nil {
		detail.Settings = map[string]any{}
	}
	detail.ConfigFiles = []wire.ConfigFile{}
	for _, file := range template.ConfigFiles {
		detail.ConfigFiles = append(detail.ConfigFiles, wire.ConfigFile{
			Path: file.Path, Format: file.Format, RestartRequired: file.RestartRequired,
		})
	}
	for _, port := range template.Ports {
		entry := wire.GamePort{Name: port.Name, Container: port.Container, Protocol: port.Protocol}
		if !port.Loopback {
			hostPort := ports[port.Name]
			entry.Host = &hostPort
		}
		detail.Ports = append(detail.Ports, entry)
	}
	backupRows, err := s.db.Query(`SELECT id, bytes, reason, created_at FROM backups WHERE game_id = ?`, id)
	if err != nil {
		return wire.GameDetail{}, err
	}
	defer backupRows.Close()
	for backupRows.Next() {
		var summary wire.BackupSummary
		if err := backupRows.Scan(&summary.ID, &summary.Bytes, &summary.Reason, &summary.CreatedAt); err != nil {
			return wire.GameDetail{}, err
		}
		detail.Backups = append(detail.Backups, summary)
	}
	return detail, nil
}

type CreateGameInput struct {
	TemplateID   string
	DisplayName  string
	EULAAccepted bool
	Answers      gametemplates.Answers
	Limits       gametemplates.Limits
	GamePort     *int
}

func (s *GameService) Create(ctx context.Context, input CreateGameInput, meta GameMeta) (wire.CreateGameResponse, error) {
	template, err := s.templateOf(input.TemplateID)
	if err != nil {
		return wire.CreateGameResponse{}, err
	}
	if !input.EULAAccepted {
		return wire.CreateGameResponse{}, &GameInvalid{Message: "You must accept the game maker's licence before starting."}
	}
	slug, err := s.uniqueSlug(input.DisplayName, template.ID)
	if err != nil {
		return wire.CreateGameResponse{}, err
	}
	gamePort := template.Ports[0].Container
	if input.GamePort != nil {
		gamePort = *input.GamePort
	}
	answers := input.Answers
	if len(answers) == 0 {
		answers = gametemplates.DefaultAnswers(template)
	}
	generated, err := gametemplates.GenerateGame(gametemplates.GenerateInput{
		Template: template, Slug: slug, Answers: answers, Limits: input.Limits,
		GamePort: gamePort, Host: s.hostCapacity(ctx),
	})
	if err != nil {
		var rejected *gametemplates.RejectedError
		if errors.As(err, &rejected) {
			return wire.CreateGameResponse{}, &GameInvalid{Message: rejected.Message}
		}
		return wire.CreateGameResponse{}, err
	}

	// A secret travels in the stack's .env (mode 600), never in the
	// world-readable compose file.
	passwordKey := consolePasswordKey(template)
	rconSecret := ""
	if passwordKey != "" {
		rconSecret = generated.Secrets[passwordKey]
	}
	var rconPort *int
	if rconSecret != "" {
		for _, port := range template.Ports {
			if port.Container == template.Console.Port {
				if value, ok := generated.Ports[port.Name]; ok {
					rconPort = &value
				}
			}
		}
	}
	var envText *string
	if text := envFileText(generated.Secrets); text != "" {
		envText = &text
	}
	id := ids.NewID()
	start := false
	created, _, err := s.stacks.Create(ctx, StackCreateInput{
		Name: slug, Compose: generated.Compose, Env: envText, Start: &start,
	}, StackMeta{UserID: meta.UserID, IP: meta.IP})
	if err != nil {
		var portErr *PortInUseError
		if errors.As(err, &portErr) {
			return wire.CreateGameResponse{}, &GameInvalid{Message: portErr.Error()}
		}
		return wire.CreateGameResponse{}, err
	}
	stackID := created.ID
	cleanup := func() {
		_, _ = s.db.Exec(`DELETE FROM games WHERE id = ?`, id)
		_ = s.stacks.Remove(context.Background(), stackID, true, false, StackMeta{UserID: meta.UserID, IP: meta.IP})
	}
	dataDir := filepath.Join(created.Path, "data")
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		cleanup()
		return wire.CreateGameResponse{}, err
	}
	grantDataAccess(dataDir)
	for _, mount := range template.Mounts {
		if err := os.MkdirAll(filepath.Join(created.Path, mount.Name), 0o755); err != nil {
			cleanup()
			return wire.CreateGameResponse{}, err
		}
	}
	for _, file := range generated.Files {
		target := filepath.Join(dataDir, file.Path)
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			cleanup()
			return wire.CreateGameResponse{}, err
		}
		if _, err := os.Stat(target); errors.Is(err, os.ErrNotExist) {
			if err := os.WriteFile(target, []byte(file.Content), 0o644); err != nil {
				cleanup()
				return wire.CreateGameResponse{}, err
			}
		}
	}
	if template.DataOwner != nil {
		// Some images run as a fixed user. If Sett is not allowed to give the
		// folder to it, say so now instead of letting the game crash-loop.
		ownerErr := os.Chown(dataDir, template.DataOwner.UID, template.DataOwner.GID)
		if ownerErr == nil {
			for _, file := range generated.Files {
				if err := os.Chown(filepath.Join(dataDir, file.Path), template.DataOwner.UID, template.DataOwner.GID); err != nil {
					ownerErr = err
				}
			}
		}
		if ownerErr != nil {
			cleanup()
			return wire.CreateGameResponse{}, &GameInvalid{Message: "Cannot prepare the " + template.Name + " data folder (permission denied). Sett runs as its own user and could not give the folder to the user the game runs as."}
		}
	}

	limitsJSON, _ := json.Marshal(generated.Limits)
	settingsJSON, _ := json.Marshal(answers)
	var encryptedSecret any
	if rconSecret != "" {
		encrypted, err := security.EncryptSecret(s.secretKey, rconSecret)
		if err != nil {
			cleanup()
			return wire.CreateGameResponse{}, err
		}
		encryptedSecret = encrypted
	}
	var rconTransport, rconHost any
	if template.Console.Transport != "" {
		rconTransport = template.Console.Transport
	}
	if rconPort != nil {
		rconHost = "127.0.0.1"
	}
	if _, err := s.db.Exec(
		`INSERT INTO games (id, host_id, stack_id, app_id, template_id, display_name, console_mode,
		 rcon_transport, rcon_host, rcon_port, rcon_secret, data_target, game_port, query_port,
		 limits_json, settings, auto_backup, backup_keep, backup_hour, created_at)
		 VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 0, 3, 3, ?)`,
		id, s.hostID, stackID, template.ID, input.DisplayName, template.Console.Mode,
		rconTransport, rconHost, anyPtr(rconPort), encryptedSecret, template.DataTarget,
		gamePort, string(limitsJSON), string(settingsJSON), s.now(),
	); err != nil {
		cleanup()
		return wire.CreateGameResponse{}, err
	}
	job, err := s.stacks.Action(ctx, stackID, StackUp, StackMeta{UserID: meta.UserID, IP: meta.IP}, false)
	if err != nil {
		var portErr *PortInUseError
		if errors.As(err, &portErr) {
			cleanup()
			return wire.CreateGameResponse{}, &GameInvalid{Message: portErr.Error()}
		}
		cleanup()
		return wire.CreateGameResponse{}, err
	}
	hostID := s.hostID
	target := input.DisplayName
	_ = WriteAudit(s.db, AuditEntry{
		UserID: meta.UserID, HostID: &hostID, Action: "game.create", Target: &target,
		Detail: map[string]any{"gameId": id, "templateId": template.ID, "eulaAccepted": true}, IP: meta.IP,
	})
	s.events.Publish(wire.GameStateEvent(0, id, string(wire.GameStateStarting), nil))
	jobID := job.ID
	return wire.CreateGameResponse{GameID: id, StackID: stackID, State: wire.GameStateStarting, JobID: &jobID}, nil
}

func consolePasswordKey(template *gametemplates.Template) string {
	if template.Console.Mode == "rcon" && template.Console.Transport == "socket" {
		return template.Console.PasswordEnv
	}
	return ""
}

func envFileText(secrets map[string]string) string {
	if len(secrets) == 0 {
		return ""
	}
	keys := make([]string, 0, len(secrets))
	for key := range secrets {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	lines := make([]string, 0, len(keys))
	for _, key := range keys {
		lines = append(lines, key+"="+secrets[key])
	}
	return strings.Join(lines, "\n") + "\n"
}

func (s *GameService) saveFirst(ctx context.Context, game *gameRow, graceful *gametemplates.GracefulStop) {
	container := s.containerFor(game)
	if container == nil || container.State != string(wire.AppStateRunning) {
		return
	}
	for _, command := range graceful.Commands {
		switch game.ConsoleMode {
		case "stdin":
			_ = s.agent.SendConsoleInput(ctx, container.ID, command+"\n")
		case "rcon":
			if target, err := s.rconTarget(game); err == nil {
				_, _ = s.agent.GameRcon(ctx, game.ID, command, target)
			}
		}
	}
	if graceful.WaitMs > 0 {
		time.Sleep(time.Duration(graceful.WaitMs) * time.Millisecond)
	}
}

// consoleCommands is best effort: a command that cannot reach the game must
// not stop a backup.
func (s *GameService) consoleCommands(ctx context.Context, game *gameRow, commands []string) {
	container := s.containerFor(game)
	if container == nil || container.State != string(wire.AppStateRunning) {
		return
	}
	for _, command := range commands {
		switch game.ConsoleMode {
		case "stdin":
			_ = s.agent.SendConsoleInput(ctx, container.ID, command+"\n")
		case "rcon":
			if target, err := s.rconTarget(game); err == nil {
				_, _ = s.agent.GameRcon(ctx, game.ID, command, target)
			}
		}
	}
}

func (s *GameService) Action(ctx context.Context, id string, action string, meta GameMeta) (wire.GameActionResponse, error) {
	game, err := s.row(id)
	if err != nil {
		return wire.GameActionResponse{}, err
	}
	var jobID string
	err = s.withBusy(id, func() error {
		template, err := s.templateOf(game.TemplateID)
		if err != nil {
			return err
		}
		stack, err := s.stackOf(game)
		if err != nil {
			return err
		}
		// Stop is a save, not a kill: the game gets its shutdown command and a
		// moment to finish writing, and only then SIGTERM.
		if action != "start" && template.GracefulStop != nil && len(template.GracefulStop.Commands) > 0 {
			s.saveFirst(ctx, game, template.GracefulStop)
		}
		verb := StackUp
		switch action {
		case "stop":
			verb = StackDown
		case "restart":
			verb = StackRestart
		}
		job, err := s.stacks.Action(ctx, stack.ID, verb, StackMeta{UserID: meta.UserID, IP: meta.IP}, action == "stop")
		if err != nil {
			return err
		}
		jobID = job.ID
		hostID := s.hostID
		target := game.DisplayName
		_ = WriteAudit(s.db, AuditEntry{
			UserID: meta.UserID, HostID: &hostID, Action: "game." + action, Target: &target,
			Detail: map[string]any{"gameId": id}, IP: meta.IP,
		})
		state := string(wire.GameStateStarting)
		if action == "stop" {
			state = string(wire.GameStateStopping)
		}
		s.events.Publish(wire.GameStateEvent(0, id, state, nil))
		return nil
	})
	if err != nil {
		return wire.GameActionResponse{}, err
	}
	return wire.GameActionResponse{JobID: jobID}, nil
}

func (s *GameService) Command(ctx context.Context, id, command string, meta GameMeta) (wire.GameCommandResponse, error) {
	game, err := s.row(id)
	if err != nil {
		return wire.GameCommandResponse{}, err
	}
	decision := s.limiter.Hit(id)
	if !decision.Allowed {
		return wire.GameCommandResponse{}, &GameRateLimited{RetryAfterSeconds: decision.RetryAfterSeconds}
	}
	// Written before the command runs, so a refused or failed command is on
	// record too.
	hostID := s.hostID
	target := game.DisplayName
	_ = WriteAudit(s.db, AuditEntry{
		UserID: meta.UserID, HostID: &hostID, Action: "game.command", Target: &target,
		Detail: map[string]any{"gameId": id, "verb": verbOf(command)}, IP: meta.IP,
	})
	if game.ConsoleMode == "log" {
		return wire.GameCommandResponse{}, &GameConsoleReadOnly{}
	}
	if game.ConsoleMode == "stdin" {
		container, err := s.runningContainer(game)
		if err != nil {
			return wire.GameCommandResponse{}, err
		}
		if err := s.agent.SendConsoleInput(ctx, container.ID, command+"\n"); err != nil {
			return wire.GameCommandResponse{}, err
		}
		return wire.GameCommandResponse{}, nil
	}
	if _, err := s.runningContainer(game); err != nil {
		return wire.GameCommandResponse{}, err
	}
	targetSpec, err := s.rconTarget(game)
	if err != nil {
		return wire.GameCommandResponse{}, err
	}
	output, err := s.agent.GameRcon(ctx, game.ID, command, targetSpec)
	if err != nil {
		return wire.GameCommandResponse{}, &GameConsoleUnavailable{Message: err.Error()}
	}
	if output == "" {
		return wire.GameCommandResponse{}, nil
	}
	reply := wire.ConsoleReplyPrefix + output
	return wire.GameCommandResponse{Output: &reply}, nil
}

func (s *GameService) Players(ctx context.Context, id string) (wire.PlayerCount, error) {
	game, err := s.row(id)
	if err != nil {
		return wire.PlayerCount{}, err
	}
	template, err := s.templateOf(game.TemplateID)
	if err != nil {
		return wire.PlayerCount{}, err
	}
	s.mu.Lock()
	cached, hasCache := s.playerCache[id]
	s.mu.Unlock()
	if hasCache && s.now()-cached.At < playerCacheMs {
		return cached.Value, nil
	}
	if template.Players.Method == "none" {
		return wire.PlayerCount{UnknownReason: "This game does not report players."}, nil
	}
	container := s.containerFor(game)
	if container == nil || container.State != string(wire.AppStateRunning) {
		return wire.PlayerCount{UnknownReason: "The server is not running."}, nil
	}
	value := wire.PlayerCount{UnknownReason: "The server did not answer yet."}
	switch template.Players.Method {
	case "rcon":
		if template.Players.Command != "" {
			if target, err := s.rconTarget(game); err == nil {
				if output, err := s.agent.GameRcon(ctx, game.ID, template.Players.Command, target); err == nil {
					value = parsePlayersRcon(output, template.Players.Regex)
				}
			}
		}
	case "log":
		if lines, err := s.agent.AppLogs(ctx, container.ID, 500); err == nil {
			texts := make([]string, 0, len(lines))
			for _, line := range lines {
				texts = append(texts, line.Text)
			}
			value = PlayersFromLog(texts, template.Players)
		}
	}
	s.mu.Lock()
	s.playerCache[id] = cachedPlayers{At: s.now(), Value: value}
	s.mu.Unlock()
	return value, nil
}

func parsePlayersRcon(output, pattern string) wire.PlayerCount {
	if pattern == "" {
		return wire.PlayerCount{UnknownReason: "The server did not answer yet."}
	}
	re, err := regexp.Compile(pattern)
	if err != nil {
		return wire.PlayerCount{UnknownReason: "The server did not answer yet."}
	}
	match := re.FindStringSubmatch(output)
	if match == nil {
		return wire.PlayerCount{UnknownReason: "The server did not answer yet."}
	}
	online, _ := strconv.Atoi(match[1])
	value := wire.PlayerCount{Online: &online}
	if len(match) > 2 && match[2] != "" {
		if maximum, err := strconv.Atoi(match[2]); err == nil {
			value.Max = &maximum
		}
	}
	if len(match) > 3 && match[3] != "" {
		var names []string
		for _, name := range strings.Split(match[3], ",") {
			if trimmed := strings.TrimSpace(name); trimmed != "" {
				names = append(names, trimmed)
			}
		}
		value.Names = names
	}
	return value
}

// PlayersFromLog is a best guess: the count line the server prints itself is
// trusted most, otherwise joins minus leaves in the tail. Every result is
// marked estimated, so the UI never shows it as exact.
func PlayersFromLog(lines []string, players gametemplates.Players) wire.PlayerCount {
	unknown := wire.PlayerCount{
		Estimated: true, UnknownReason: "The server has not reported players yet.",
	}
	if players.CountRegex != "" {
		count, err := regexp.Compile(players.CountRegex)
		if err == nil {
			for index := len(lines) - 1; index >= 0; index-- {
				if match := count.FindStringSubmatch(lines[index]); match != nil {
					online, _ := strconv.Atoi(match[1])
					if online < 0 {
						online = 0
					}
					return wire.PlayerCount{Online: &online, Estimated: true}
				}
			}
		}
	}
	if players.JoinRegex != "" && players.LeaveRegex != "" {
		joined, joinErr := regexp.Compile(players.JoinRegex)
		left, leaveErr := regexp.Compile(players.LeaveRegex)
		if joinErr == nil && leaveErr == nil {
			online := 0
			seen := false
			for _, line := range lines {
				if joined.MatchString(line) {
					online++
					seen = true
				} else if left.MatchString(line) {
					online = max(0, online-1)
					seen = true
				}
			}
			if seen {
				return wire.PlayerCount{Online: &online, Estimated: true}
			}
		}
	}
	return unknown
}

// ScheduledBackupDue: a game's daily backup is due in its hour, and not
// already run today.
func ScheduledBackupDue(hour, backupHour int, lastScheduledAt *int64, now int64) bool {
	if hour != backupHour {
		return false
	}
	if lastScheduledAt == nil {
		return true
	}
	// The hour window stays open for an hour, so "not in the last 20" means
	// once a day without needing a calendar.
	return now-*lastScheduledAt >= 20*60*60*1000
}

func (s *GameService) SetLimits(ctx context.Context, id string, limits gametemplates.Limits, confirmRunning bool, meta GameMeta) (wire.GameActionResponse, error) {
	var jobID string
	err := s.withBusy(id, func() error {
		game, err := s.row(id)
		if err != nil {
			return err
		}
		template, err := s.templateOf(game.TemplateID)
		if err != nil {
			return err
		}
		container := s.containerFor(game)
		if container != nil && container.State == string(wire.AppStateRunning) && !confirmRunning {
			return &GameInvalid{Message: "Players will be disconnected. Confirm to change the limits."}
		}
		stack, err := s.stackOf(game)
		if err != nil {
			return err
		}
		secrets := map[string]string{}
		if passwordKey := consolePasswordKey(template); passwordKey != "" && game.RconSecret != nil {
			password, err := security.DecryptSecret(s.secretKey, *game.RconSecret)
			if err != nil {
				return &GameInvalid{Message: "Sett cannot read the console password for this server: it was saved under a different secret key. Change the limits in the compose file instead."}
			}
			secrets[passwordKey] = password
		}
		gamePort := template.Ports[0].Container
		if game.GamePort != nil {
			gamePort = *game.GamePort
		}
		// Compose files are user files: one edited by hand is not overwritten.
		// The file on disk is compared with what Sett itself would write.
		pristine, err := gametemplates.GenerateGame(gametemplates.GenerateInput{
			Template: template, Slug: stack.Name, Answers: s.settingsOf(game),
			Limits: s.limitsOf(game), GamePort: gamePort, Secrets: secrets,
		})
		if err != nil {
			return err
		}
		onDisk, err := s.stacks.Detail(ctx, stack.ID)
		if err != nil {
			return err
		}
		if strings.ReplaceAll(onDisk.Compose, "\r\n", "\n") != pristine.Compose {
			return &GameInvalid{Message: "This server's compose file was edited by hand, so Sett will not overwrite it. Change the limits in the file itself instead."}
		}
		applied, err := gametemplates.GenerateGame(gametemplates.GenerateInput{
			Template: template, Slug: stack.Name, Answers: s.settingsOf(game),
			Limits: limits, GamePort: gamePort, Secrets: secrets, Host: s.hostCapacity(ctx),
		})
		if err != nil {
			var rejected *gametemplates.RejectedError
			if errors.As(err, &rejected) {
				return &GameInvalid{Message: rejected.Message}
			}
			return err
		}
		if _, err := s.stacks.Update(ctx, stack.ID, &applied.Compose, nil, StackMeta{UserID: meta.UserID, IP: meta.IP}); err != nil {
			return err
		}
		encoded, _ := json.Marshal(applied.Limits)
		if _, err := s.db.Exec(`UPDATE games SET limits_json = ? WHERE id = ?`, string(encoded), id); err != nil {
			return err
		}
		job, err := s.stacks.Action(ctx, stack.ID, StackUp, StackMeta{UserID: meta.UserID, IP: meta.IP}, false)
		if err != nil {
			var portErr *PortInUseError
			if errors.As(err, &portErr) {
				return &GameInvalid{Message: portErr.Error()}
			}
			return err
		}
		jobID = job.ID
		hostID := s.hostID
		target := game.DisplayName
		_ = WriteAudit(s.db, AuditEntry{
			UserID: meta.UserID, HostID: &hostID, Action: "game.limits", Target: &target,
			Detail: map[string]any{"gameId": id, "cpus": applied.Limits.CPUs, "memoryMb": applied.Limits.MemoryMb},
			IP:     meta.IP,
		})
		return nil
	})
	if err != nil {
		return wire.GameActionResponse{}, err
	}
	return wire.GameActionResponse{JobID: jobID}, nil
}

func (s *GameService) Remove(ctx context.Context, id string, input wire.DeleteGameRequest, meta GameMeta) error {
	game, err := s.row(id)
	if err != nil {
		return err
	}
	if !input.Confirm || input.ConfirmText != game.DisplayName {
		return &GameInvalid{Message: "Type the server name exactly to confirm."}
	}
	return s.withBusy(id, func() error {
		stack, err := s.stackOf(game)
		if err != nil {
			return err
		}
		// The compose file goes too: with it still there the next scan would
		// offer this folder as a stack again. The data folder is kept unless
		// the person explicitly chose to erase it below.
		if err := s.stacks.Remove(ctx, stack.ID, true, false, StackMeta{UserID: meta.UserID, IP: meta.IP}); err != nil {
			return err
		}
		if _, err := s.db.Exec(`DELETE FROM backups WHERE game_id = ?`, id); err != nil {
			return err
		}
		if _, err := s.db.Exec(`DELETE FROM games WHERE id = ?`, id); err != nil {
			return err
		}
		if input.EraseData {
			// The explicit choice behind the toggle: the world and the
			// archives kept for this game go for good.
			dataDir := filepath.Join(stack.Path, "data")
			if err := os.RemoveAll(dataDir); err != nil {
				return err
			}
			if err := os.RemoveAll(filepath.Join(s.dataDir, "backups", id)); err != nil {
				return err
			}
			_ = os.Remove(stack.Path)
		} else if input.DeleteData {
			// Not a delete: the data is moved aside so it can be found.
			dataDir := filepath.Join(stack.Path, "data")
			if _, err := os.Stat(dataDir); err == nil {
				if err := os.Rename(dataDir, dataDir+".deleted-"+strconv.FormatInt(s.now(), 10)); err != nil {
					return err
				}
			}
		}
		hostID := s.hostID
		target := game.DisplayName
		return WriteAudit(s.db, AuditEntry{
			UserID: meta.UserID, HostID: &hostID, Action: "game.remove", Target: &target,
			Detail: map[string]any{"gameId": id, "deleteData": input.DeleteData, "eraseData": input.EraseData}, IP: meta.IP,
		})
	})
}

func (s *GameService) CreateBackup(ctx context.Context, id, reason string, meta GameMeta) (wire.BackupSummary, error) {
	var summary wire.BackupSummary
	err := s.withBusy(id, func() error {
		game, err := s.row(id)
		if err != nil {
			return err
		}
		template, err := s.templateOf(game.TemplateID)
		if err != nil {
			return err
		}
		// Pause the world's saving while tar reads it, then let it save again.
		s.consoleCommands(ctx, game, template.Backup.Before)
		path, bytes, createErr := s.agent.BackupCreate(ctx, id)
		s.consoleCommands(ctx, game, template.Backup.After)
		if createErr != nil {
			return createErr
		}
		backupID := ids.NewID()
		createdAt := s.now()
		if _, err := s.db.Exec(
			`INSERT INTO backups (id, game_id, path, bytes, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
			backupID, id, path, bytes, reason, createdAt,
		); err != nil {
			return err
		}
		// Retention removes archives; their rows go with them. A pre-restore
		// folder is not an archive and is never pruned.
		if removed, err := s.agent.BackupPrune(ctx, id, game.BackupKeep); err == nil {
			for _, removedPath := range removed {
				_, _ = s.db.Exec(`DELETE FROM backups WHERE path = ?`, removedPath)
			}
		}
		hostID := s.hostID
		target := game.DisplayName
		_ = WriteAudit(s.db, AuditEntry{
			UserID: meta.UserID, HostID: &hostID, Action: "game.backup", Target: &target,
			Detail: map[string]any{"gameId": id, "backupId": backupID, "bytes": bytes, "reason": reason},
			IP:     meta.IP,
		})
		summary = wire.BackupSummary{ID: backupID, Bytes: bytes, Reason: reason, CreatedAt: createdAt}
		return nil
	})
	return summary, err
}

func (s *GameService) backupOf(gameID, backupID string) (*backupRow, error) {
	row := s.db.QueryRow(`SELECT `+backupColumns+` FROM backups WHERE game_id = ? AND id = ?`, gameID, backupID)
	backup, err := scanBackup(row)
	if err == sql.ErrNoRows || backup == nil {
		return nil, &GameInvalid{Message: "That backup is not here any more."}
	}
	return backup, err
}

func (s *GameService) RestoreBackup(ctx context.Context, id, backupID string, meta GameMeta) (wire.RestoreBackupResponse, error) {
	var response wire.RestoreBackupResponse
	err := s.withBusy(id, func() error {
		game, err := s.row(id)
		if err != nil {
			return err
		}
		backup, err := s.backupOf(id, backupID)
		if err != nil {
			return err
		}
		template, err := s.templateOf(game.TemplateID)
		if err != nil {
			return err
		}
		stack, err := s.stackOf(game)
		if err != nil {
			return err
		}
		if container := s.containerFor(game); container != nil && container.State == string(wire.AppStateRunning) {
			if template.GracefulStop != nil {
				s.saveFirst(ctx, game, template.GracefulStop)
			}
			// Waits for the server to be down: the archive must not be
			// unpacked under a running world.
			if err := s.stacks.ActionNow(ctx, stack.ID, StackDown, StackMeta{UserID: meta.UserID, IP: meta.IP}); err != nil {
				return err
			}
		}
		previous, err := s.agent.BackupRestore(ctx, id, backup.Path)
		if err != nil {
			return err
		}
		job, err := s.stacks.Action(ctx, stack.ID, StackUp, StackMeta{UserID: meta.UserID, IP: meta.IP}, false)
		if err != nil {
			return err
		}
		response = wire.RestoreBackupResponse{JobID: job.ID, PreviousDataPath: previous}
		hostID := s.hostID
		target := game.DisplayName
		_ = WriteAudit(s.db, AuditEntry{
			UserID: meta.UserID, HostID: &hostID, Action: "game.restore", Target: &target,
			Detail: map[string]any{"gameId": id, "backupId": backupID, "previousDataPath": previous},
			IP:     meta.IP,
		})
		s.events.Publish(wire.GameStateEvent(0, id, string(wire.GameStateStarting), nil))
		return nil
	})
	return response, err
}

func (s *GameService) DeleteBackup(ctx context.Context, id, backupID string, meta GameMeta) error {
	return s.withBusy(id, func() error {
		game, err := s.row(id)
		if err != nil {
			return err
		}
		backup, err := s.backupOf(id, backupID)
		if err != nil {
			return err
		}
		if err := s.agent.BackupDelete(ctx, id, backup.Path); err != nil {
			return err
		}
		if _, err := s.db.Exec(`DELETE FROM backups WHERE id = ?`, backupID); err != nil {
			return err
		}
		hostID := s.hostID
		target := game.DisplayName
		return WriteAudit(s.db, AuditEntry{
			UserID: meta.UserID, HostID: &hostID, Action: "game.backup.delete", Target: &target,
			Detail: map[string]any{"gameId": id, "backupId": backupID}, IP: meta.IP,
		})
	})
}

func (s *GameService) SetBackupSettings(ctx context.Context, id string, input wire.BackupSettingsRequest, meta GameMeta) (wire.GameDetail, error) {
	game, err := s.row(id)
	if err != nil {
		return wire.GameDetail{}, err
	}
	if input.AutoBackup != nil {
		value := 0
		if *input.AutoBackup {
			value = 1
		}
		if _, err := s.db.Exec(`UPDATE games SET auto_backup = ? WHERE id = ?`, value, id); err != nil {
			return wire.GameDetail{}, err
		}
	}
	if input.BackupKeep != nil {
		if _, err := s.db.Exec(`UPDATE games SET backup_keep = ? WHERE id = ?`, *input.BackupKeep, id); err != nil {
			return wire.GameDetail{}, err
		}
	}
	if input.BackupHour != nil {
		if _, err := s.db.Exec(`UPDATE games SET backup_hour = ? WHERE id = ?`, *input.BackupHour, id); err != nil {
			return wire.GameDetail{}, err
		}
	}
	hostID := s.hostID
	target := game.DisplayName
	_ = WriteAudit(s.db, AuditEntry{
		UserID: meta.UserID, HostID: &hostID, Action: "game.backup.settings", Target: &target,
		Detail: map[string]any{"gameId": id}, IP: meta.IP,
	})
	return s.Detail(ctx, id)
}

// StartPlayerRefresh republishes each game's player count every two minutes.
func (s *GameService) StartPlayerRefresh(ctx context.Context) func() {
	stop := make(chan struct{})
	go func() {
		ticker := time.NewTicker(2 * time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-stop:
				return
			case <-ctx.Done():
				return
			case <-ticker.C:
				rows, err := s.db.Query(`SELECT `+gameColumns+` FROM games WHERE host_id = ?`, s.hostID)
				if err != nil {
					continue
				}
				var all []*gameRow
				for rows.Next() {
					if game, err := scanGame(rows); err == nil {
						all = append(all, game)
					}
				}
				rows.Close()
				for _, game := range all {
					value, err := s.Players(ctx, game.ID)
					if err != nil {
						continue
					}
					s.events.Publish(wire.GameStateEvent(0, game.ID, string(s.stateOf(game)), value.Online))
				}
			}
		}
	}()
	var once sync.Once
	return func() { once.Do(func() { close(stop) }) }
}

// StartBackupSchedule runs the daily backup once an hour checks each game.
func (s *GameService) StartBackupSchedule(ctx context.Context) func() {
	stop := make(chan struct{})
	go func() {
		ticker := time.NewTicker(time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-stop:
				return
			case <-ctx.Done():
				return
			case <-ticker.C:
				now := s.now()
				hour := time.UnixMilli(now).Hour()
				rows, err := s.db.Query(`SELECT `+gameColumns+` FROM games WHERE host_id = ? AND auto_backup = 1`, s.hostID)
				if err != nil {
					continue
				}
				var all []*gameRow
				for rows.Next() {
					if game, err := scanGame(rows); err == nil {
						all = append(all, game)
					}
				}
				rows.Close()
				for _, game := range all {
					if game.BackupHour != hour {
						continue
					}
					var last sql.NullInt64
					_ = s.db.QueryRow(
						`SELECT MAX(created_at) FROM backups WHERE game_id = ? AND reason = 'scheduled'`, game.ID,
					).Scan(&last)
					if !ScheduledBackupDue(hour, game.BackupHour, i64Ptr(last), now) {
						continue
					}
					_, _ = s.CreateBackup(ctx, game.ID, "scheduled", GameMeta{})
				}
			}
		}
	}()
	var once sync.Once
	return func() { once.Do(func() { close(stop) }) }
}

// grantDataAccess keeps the Sett user able to edit a game's files after the
// game image takes the data folder for its own user (many images chown it on
// first start). A default ACL is inherited by everything the game writes and
// survives that chown; without setfacl, or as root, there is nothing to do.
func grantDataAccess(dir string) {
	uid := os.Getuid()
	if uid == 0 {
		return
	}
	if _, err := exec.LookPath("setfacl"); err != nil {
		return
	}
	entry := "u:" + strconv.Itoa(uid) + ":rwx"
	_ = exec.Command("setfacl", "-R", "-m", entry, dir).Run()
	_ = exec.Command("setfacl", "-R", "-d", "-m", entry, dir).Run()
}
