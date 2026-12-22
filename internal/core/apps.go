package core

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/srrma/hearth/internal/agent/docker"
	"github.com/srrma/hearth/internal/ids"
	"github.com/srrma/hearth/internal/wire"
)

type AppAction string

const (
	AppStart   AppAction = "start"
	AppStop    AppAction = "stop"
	AppRestart AppAction = "restart"
	AppPause   AppAction = "pause"
	AppUnpause AppAction = "unpause"
	AppRemove  AppAction = "remove"
)

type ActOptions struct {
	TimeoutSeconds int
	Force          bool
	UserID         *string
	IP             *string
}

type AppListOptions struct {
	State     string // all, running
	Group     string // stack, none
	WithStats bool
}

// AppNotFound is deliberately outside the service so routes can map it.
type AppNotFound struct{ Message string }

func (e *AppNotFound) Error() string { return e.Message }

type AppConflict struct {
	Code    string
	Message string
}

func (e *AppConflict) Error() string { return e.Message }

func appConflict(code, message string) error { return &AppConflict{Code: code, Message: message} }

const (
	statBucket = 5 * 60 * 1000
	statKeep   = 24 * 60 * 60 * 1000
)

type appRow struct {
	ID          string
	HostID      string
	StackID     *string
	Name        string
	DisplayName *string
	Image       string
	ImageDigest *string
	State       string
	Health      *string
	ExitCode    *int
	PortsJSON   *string
	LabelsJSON  *string
	LimitsJSON  *string
	CreatedAt   *int64
	StartedAt   *int64
	UpdatedAt   int64
}

const appColumns = `id, host_id, stack_id, name, display_name, image, image_digest, state,
	health, exit_code, ports_json, labels_json, limits_json, created_at, started_at, updated_at`

func scanApp(row rowScanner) (*appRow, error) {
	var (
		app                                                              appRow
		stackID, displayName, imageDigest, health, ports, labels, limits sql.NullString
		exitCode                                                         sql.NullInt64
		createdAt, startedAt                                             sql.NullInt64
	)
	err := row.Scan(&app.ID, &app.HostID, &stackID, &app.Name, &displayName, &app.Image,
		&imageDigest, &app.State, &health, &exitCode, &ports, &labels, &limits,
		&createdAt, &startedAt, &app.UpdatedAt)
	if err != nil {
		return nil, err
	}
	app.StackID = strPtr(stackID)
	app.DisplayName = strPtr(displayName)
	app.ImageDigest = strPtr(imageDigest)
	app.Health = strPtr(health)
	app.PortsJSON = strPtr(ports)
	app.LabelsJSON = strPtr(labels)
	app.LimitsJSON = strPtr(limits)
	app.ExitCode = intPtr(exitCode)
	app.CreatedAt = i64Ptr(createdAt)
	app.StartedAt = i64Ptr(startedAt)
	return &app, nil
}

type AppService struct {
	db        DB
	agent     AgentClient
	hostID    string
	stacksDir string
	events    *EventBus

	mu          sync.Mutex
	recentStats map[string][]wire.AppStatsNow
	busy        map[string]bool
	stopped     bool
	inFlight    chan struct{}
}

func NewAppService(db DB, agent AgentClient, hostID, stacksDir string, events *EventBus) *AppService {
	return &AppService{
		db: db, agent: agent, hostID: hostID, stacksDir: stacksDir, events: events,
		recentStats: map[string][]wire.AppStatsNow{}, busy: map[string]bool{},
	}
}

func parseJSON[T any](value *string, fallback T) T {
	if value == nil || *value == "" {
		return fallback
	}
	var parsed T
	if err := json.Unmarshal([]byte(*value), &parsed); err != nil {
		return fallback
	}
	return parsed
}

type stackRow struct {
	ID          string
	HostID      string
	Name        string
	Path        string
	ComposeFile string
	EnvFile     *string
	Source      string
	Managed     bool
	CreatedAt   int64
	UpdatedAt   int64
}

func scanStack(row rowScanner) (*stackRow, error) {
	var stack stackRow
	var envFile sql.NullString
	var managed int
	err := row.Scan(&stack.ID, &stack.HostID, &stack.Name, &stack.Path, &stack.ComposeFile,
		&envFile, &stack.Source, &managed, &stack.CreatedAt, &stack.UpdatedAt)
	if err != nil {
		return nil, err
	}
	stack.EnvFile = strPtr(envFile)
	stack.Managed = managed == 1
	return &stack, nil
}

func (s *AppService) stackRows() (map[string]*stackRow, error) {
	rows, err := s.db.Query(`SELECT id, host_id, name, path, compose_file, env_file, source, managed, created_at, updated_at FROM stacks WHERE host_id = ?`, s.hostID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]*stackRow{}
	for rows.Next() {
		stack, err := scanStack(rows)
		if err != nil {
			return nil, err
		}
		out[stack.ID] = stack
	}
	return out, rows.Err()
}

func (s *AppService) toSummary(row *appRow, stackByID map[string]*stackRow, withStats bool) wire.AppSummary {
	summary := wire.AppSummary{
		ID: row.ID, HostID: row.HostID, Name: row.Name, DisplayName: row.DisplayName,
		Image: row.Image, ImageDigest: row.ImageDigest, State: wire.AppState(row.State),
		Health: wire.AppHealth("none"), ExitCode: row.ExitCode,
		Ports:   parseJSON(row.PortsJSON, []wire.AppPort{}),
		StackID: row.StackID, CreatedAt: row.CreatedAt, StartedAt: row.StartedAt, UpdatedAt: row.UpdatedAt,
		Limits: parseJSON(row.LimitsJSON, wire.AppLimits{}),
	}
	if summary.Ports == nil {
		summary.Ports = []wire.AppPort{}
	}
	if row.Health != nil {
		summary.Health = wire.AppHealth(*row.Health)
	}
	if stack := stackByIDOrNil(stackByID, row.StackID); stack != nil {
		name := stack.Name
		managed := stack.Managed
		summary.StackName = &name
		summary.StackManaged = &managed
	}
	summary.ComposeService = composeServiceOf(row)
	if withStats {
		summary.Stats = s.latestStat(row)
	}
	return summary
}

func stackByIDOrNil(stacks map[string]*stackRow, id *string) *stackRow {
	if id == nil {
		return nil
	}
	return stacks[*id]
}

// latestStat: a stopped container has no current usage; the last sample is
// history, not "now".
func (s *AppService) latestStat(row *appRow) *wire.AppStatsSummary {
	if row.State != string(wire.AppStateRunning) {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	samples := s.recentStats[row.ID]
	if len(samples) == 0 {
		return nil
	}
	last := samples[len(samples)-1]
	return &wire.AppStatsSummary{CPUPct: last.CPUPct, MemUsed: last.MemUsed, MemLimit: last.MemLimit}
}

// Sync coalesces: a second caller waits for the one already running instead of
// stacking Docker calls.
func (s *AppService) Sync(ctx context.Context) error {
	s.mu.Lock()
	if s.stopped {
		s.mu.Unlock()
		return nil
	}
	if s.inFlight != nil {
		ch := s.inFlight
		s.mu.Unlock()
		<-ch
		return nil
	}
	ch := make(chan struct{})
	s.inFlight = ch
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.inFlight = nil
		s.mu.Unlock()
		close(ch)
	}()
	return s.runSync(ctx)
}

func (s *AppService) runSync(ctx context.Context) error {
	containers, err := s.agent.ListApps(ctx)
	if err != nil {
		return err
	}
	s.mu.Lock()
	stopped := s.stopped
	s.mu.Unlock()
	if stopped {
		return nil
	}
	now := defaultNowMs()
	stacks, err := s.stackRows()
	if err != nil {
		return err
	}
	byName := map[string]*stackRow{}
	for _, stack := range stacks {
		byName[stack.Name] = stack
	}
	stackIDByContainer := map[string]string{}
	for _, container := range containers {
		name := container.Labels["com.docker.compose.project"]
		if name == "" {
			continue
		}
		dir := container.Labels["com.docker.compose.project.working_dir"]
		row := byName[name]
		if row == nil {
			inside := dir != "" && (dir == s.stacksDir || strings.HasPrefix(dir, s.stacksDir+"/"))
			source, managed := "imported", 0
			if inside {
				source, managed = "hearth", 1
			}
			if _, err := s.db.Exec(
				`INSERT INTO stacks (id, host_id, name, path, compose_file, source, managed, created_at, updated_at)
				 VALUES (?, ?, ?, ?, 'compose.yaml', ?, ?, ?, ?)`,
				ids.NewID(), s.hostID, name, dir, source, managed, now, now,
			); err != nil {
				return err
			}
			row = &stackRow{ID: lastInsertStackID(s), HostID: s.hostID, Name: name, Path: dir, Source: source, Managed: managed == 1}
			if row.ID == "" {
				row, err = s.stackByName(name)
				if err != nil {
					return err
				}
			}
			byName[name] = row
		}
		stackIDByContainer[container.ID] = row.ID
	}

	previous := map[string]struct {
		state, health string
		stackID       *string
	}{}
	rows, err := s.db.Query(`SELECT id, state, health, stack_id FROM apps WHERE host_id = ?`, s.hostID)
	if err != nil {
		return err
	}
	var existingIDs []string
	for rows.Next() {
		var (
			id, state string
			health    sql.NullString
			stackID   sql.NullString
		)
		if err := rows.Scan(&id, &state, &health, &stackID); err != nil {
			rows.Close()
			return err
		}
		healthText := "none"
		if health.Valid {
			healthText = health.String
		}
		previous[id] = struct {
			state, health string
			stackID       *string
		}{state, healthText, strPtr(stackID)}
		existingIDs = append(existingIDs, id)
	}
	rows.Close()

	current := map[string]bool{}
	for _, id := range existingIDs {
		current[id] = true
	}
	var vanished []*appRow
	for _, container := range containers {
		delete(current, container.ID)
	}
	for id := range current {
		if row, err := s.appByID(id); err == nil && row != nil {
			vanished = append(vanished, row)
		}
	}

	// One transaction: a crash mid-sync must not leave half the list.
	err = withTx(s.db, func(tx DB) error {
		for _, container := range containers {
			stackID := stackIDByContainer[container.ID]
			var stackValue any
			if stackID != "" {
				stackValue = stackID
			}
			ports, _ := json.Marshal(container.Ports)
			labels, _ := json.Marshal(container.Labels)
			limits, _ := json.Marshal(wire.AppLimits{})
			if _, err := tx.Exec(
				`INSERT INTO apps (id, host_id, stack_id, name, image, image_digest, state, health,
				 exit_code, ports_json, labels_json, limits_json, created_at, started_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET
				  stack_id = excluded.stack_id, name = excluded.name, image = excluded.image,
				  image_digest = excluded.image_digest, state = excluded.state, health = excluded.health,
				  exit_code = excluded.exit_code, started_at = excluded.started_at,
				  ports_json = excluded.ports_json, labels_json = excluded.labels_json,
				  updated_at = excluded.updated_at`,
				container.ID, s.hostID, stackValue, container.Name, container.Image,
				anyPtr(container.ImageDigest), string(container.State), string(container.Health),
				anyPtr(container.ExitCode), string(ports), string(labels), string(limits),
				anyPtr(container.CreatedAt), anyPtr(container.StartedAt), now,
			); err != nil {
				return err
			}
		}
		for id := range current {
			if _, err := tx.Exec(`DELETE FROM apps WHERE host_id = ? AND id = ?`, s.hostID, id); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return err
	}

	affectedStacks := map[string]bool{}
	for _, container := range containers {
		before, seen := previous[container.ID]
		stackID := stackIDByContainer[container.ID]
		if !seen || before.state != string(container.State) || before.health != string(container.Health) {
			health := container.Health
			s.events.Publish(wire.AppStateEvent(0, s.hostID, container.ID, container.State, &health))
			if stackID != "" {
				affectedStacks[stackID] = true
			}
		}
	}
	for _, row := range vanished {
		if row.StackID != nil {
			affectedStacks[*row.StackID] = true
		}
	}
	for stackID := range affectedStacks {
		var running, total int
		_ = s.db.QueryRow(`SELECT COUNT(*), COALESCE(SUM(CASE WHEN state = 'running' THEN 1 ELSE 0 END), 0) FROM apps WHERE stack_id = ?`, stackID).Scan(&total, &running)
		s.events.Publish(wire.StackStateEvent(0, stackID, running, total))
	}

	liveNames := map[string]bool{}
	for _, container := range containers {
		liveNames[container.Name] = true
	}
	for _, row := range vanished {
		s.mu.Lock()
		delete(s.recentStats, row.ID)
		s.mu.Unlock()
		action := "app.vanished"
		// The same name with a new id is a recreate (a compose `up` after an
		// image pull), not a removal.
		if liveNames[row.Name] {
			action = "app.recreated"
		}
		hostID := row.HostID
		name := row.Name
		_ = WriteAudit(s.db, AuditEntry{
			HostID: &hostID, Action: action, Target: &name,
			Detail: map[string]any{"appId": row.ID, "image": row.Image},
		})
	}

	// An imported stack with nothing left in it is gone. A stack Hearth owns
	// keeps its directory and row until the user deletes it.
	liveStackIDs := map[string]bool{}
	stackRows, err := s.db.Query(`SELECT DISTINCT stack_id FROM apps WHERE host_id = ? AND stack_id IS NOT NULL`, s.hostID)
	if err != nil {
		return err
	}
	for stackRows.Next() {
		var id string
		if err := stackRows.Scan(&id); err != nil {
			stackRows.Close()
			return err
		}
		liveStackIDs[id] = true
	}
	stackRows.Close()
	for _, row := range byName {
		if !liveStackIDs[row.ID] && !row.Managed {
			if _, err := s.db.Exec(`DELETE FROM stacks WHERE id = ?`, row.ID); err != nil {
				return err
			}
		}
	}

	// Container stats are a sample of the last 24 h, kept in memory.
	for _, container := range containers {
		s.mu.Lock()
		stopped := s.stopped
		s.mu.Unlock()
		if stopped {
			return nil
		}
		if container.State != wire.AppStateRunning {
			continue
		}
		sample, err := s.agent.AppStats(ctx, container.ID)
		if err != nil {
			// A container can exit between the list and the stats call.
			continue
		}
		s.mu.Lock()
		kept := append(s.recentStats[container.ID], sample.AppStatsNow)
		cutoff := now - statKeep
		filtered := kept[:0]
		for _, entry := range kept {
			if entry.TS >= cutoff {
				filtered = append(filtered, entry)
			}
		}
		s.recentStats[container.ID] = filtered
		s.mu.Unlock()
	}
	return nil
}

func lastInsertStackID(s *AppService) string {
	var id string
	_ = s.db.QueryRow(`SELECT id FROM stacks WHERE host_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`, s.hostID).Scan(&id)
	return id
}

func (s *AppService) stackByName(name string) (*stackRow, error) {
	row := s.db.QueryRow(`SELECT id, host_id, name, path, compose_file, env_file, source, managed, created_at, updated_at FROM stacks WHERE host_id = ? AND name = ?`, s.hostID, name)
	stack, err := scanStack(row)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	return stack, err
}

func (s *AppService) appByID(id string) (*appRow, error) {
	row := s.db.QueryRow(`SELECT `+appColumns+` FROM apps WHERE id = ?`, id)
	app, err := scanApp(row)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	return app, err
}

func (s *AppService) requireRow(id string) (*appRow, error) {
	row, err := s.appByID(id)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, &AppNotFound{Message: "Hearth does not know that app. It may have been removed."}
	}
	return row, nil
}

func (s *AppService) List(options AppListOptions) ([]wire.AppSummary, error) {
	stacks, err := s.stackRows()
	if err != nil {
		return nil, err
	}
	rows, err := s.db.Query(`SELECT `+appColumns+` FROM apps WHERE host_id = ?`, s.hostID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []wire.AppSummary
	for rows.Next() {
		row, err := scanApp(rows)
		if err != nil {
			return nil, err
		}
		if options.State == "running" && row.State != string(wire.AppStateRunning) {
			continue
		}
		if options.Group == "none" && row.StackID != nil {
			continue
		}
		if options.Group == "stack" && row.StackID == nil {
			continue
		}
		out = append(out, s.toSummary(row, stacks, options.WithStats))
	}
	sort.SliceStable(out, func(i, j int) bool {
		left, right := out[i].Name, out[j].Name
		if out[i].StackName != nil {
			left = *out[i].StackName
		}
		if out[j].StackName != nil {
			right = *out[j].StackName
		}
		return left < right
	})
	return out, rows.Err()
}

func (s *AppService) Find(id string) (*wire.AppSummary, error) {
	row, err := s.appByID(id)
	if err != nil || row == nil {
		return nil, err
	}
	stacks, err := s.stackRows()
	if err != nil {
		return nil, err
	}
	summary := s.toSummary(row, stacks, false)
	return &summary, nil
}

func (s *AppService) Detail(ctx context.Context, id string) (wire.AppDetail, error) {
	row, err := s.requireRow(id)
	if err != nil {
		return wire.AppDetail{}, err
	}
	inspected, err := s.agent.InspectApp(ctx, id)
	if err != nil {
		return wire.AppDetail{}, err
	}
	stacks, err := s.stackRows()
	if err != nil {
		return wire.AppDetail{}, err
	}
	ports, _ := json.Marshal(inspected.Ports)
	merged := *row
	merged.State = string(inspected.State)
	health := string(inspected.Health)
	merged.Health = &health
	merged.ExitCode = inspected.ExitCode
	merged.StartedAt = inspected.StartedAt
	merged.ImageDigest = inspected.ImageDigest
	portsText := string(ports)
	merged.PortsJSON = &portsText
	summary := s.toSummary(&merged, stacks, false)
	summary.Limits = inspected.Limits

	env := inspected.Env
	if env == nil {
		env = []wire.AppEnv{}
	}
	mounts := make([]wire.AppMount, 0, len(inspected.Mounts))
	for _, mount := range inspected.Mounts {
		mounts = append(mounts, wire.AppMount{
			Type: mount.Type, Source: mount.Source, Destination: mount.Destination, ReadOnly: mount.ReadOnly,
		})
	}
	return wire.AppDetail{AppSummary: summary, Env: env, Mounts: mounts}, nil
}

func expectedState(action AppAction, state wire.AppState) wire.AppState {
	switch action {
	case AppStart, AppRestart, AppUnpause:
		return wire.AppStateRunning
	case AppStop:
		return wire.AppStateExited
	case AppPause:
		return wire.AppStatePaused
	}
	return state
}

func (s *AppService) Act(ctx context.Context, id string, action AppAction, options ActOptions) (wire.AppSummary, error) {
	row, err := s.requireRow(id)
	if err != nil {
		return wire.AppSummary{}, err
	}
	s.mu.Lock()
	if s.busy[id] {
		s.mu.Unlock()
		return wire.AppSummary{}, appConflict("APP_BUSY", "That app is already doing something. Wait a moment.")
	}
	s.busy[id] = true
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.busy, id)
		s.mu.Unlock()
	}()

	var managed bool
	if row.StackID != nil {
		var value int
		if err := s.db.QueryRow(`SELECT managed FROM stacks WHERE id = ?`, *row.StackID).Scan(&value); err == nil {
			managed = value == 1
		}
	}
	if err := assertAllowed(row, action, options.Force, managed); err != nil {
		return wire.AppSummary{}, err
	}
	timeout := options.TimeoutSeconds
	if timeout == 0 {
		timeout = 10
	}
	switch action {
	case AppRemove:
		if err := s.agent.RemoveApp(ctx, id, options.Force); err != nil {
			return wire.AppSummary{}, err
		}
		s.mu.Lock()
		delete(s.recentStats, id)
		s.mu.Unlock()
		if _, err := s.db.Exec(`DELETE FROM apps WHERE id = ?`, id); err != nil {
			return wire.AppSummary{}, err
		}
		s.audit(row, "app.remove", options, map[string]any{"image": row.Image})
		stacks, _ := s.stackRows()
		return s.toSummary(row, stacks, false), nil
	case AppStart:
		err = s.agent.StartApp(ctx, id)
	case AppStop:
		err = s.agent.StopApp(ctx, id, timeout)
	case AppRestart:
		err = s.agent.RestartApp(ctx, id, timeout)
	case AppPause:
		err = s.agent.PauseApp(ctx, id)
	case AppUnpause:
		err = s.agent.UnpauseApp(ctx, id)
	}
	if err != nil {
		// Docker answers 304 when the container is already in the requested
		// state; the cache was stale, not the request.
		var apiErr docker.APIError
		if !(errors.As(err, &apiErr) && apiErr.Status == 304) {
			return wire.AppSummary{}, err
		}
	}

	state := expectedState(action, wire.AppState(row.State))
	health := wire.AppHealthNone
	if row.Health != nil {
		health = wire.AppHealth(*row.Health)
	}
	inspected, inspectErr := s.agent.InspectApp(ctx, id)
	if inspectErr == nil {
		state, health = inspected.State, inspected.Health
	}
	var exitCode any
	if inspected.ExitCode != nil {
		exitCode = *inspected.ExitCode
	}
	if _, err := s.db.Exec(
		`UPDATE apps SET state = ?, health = ?, exit_code = ?, updated_at = ? WHERE id = ?`,
		string(state), string(health), exitCode, defaultNowMs(), id,
	); err != nil {
		return wire.AppSummary{}, err
	}
	s.audit(row, "app."+string(action), options, map[string]any{"image": row.Image})
	s.events.Publish(wire.AppStateEvent(0, row.HostID, row.ID, state, &health))
	merged := *row
	merged.State = string(state)
	healthText := string(health)
	merged.Health = &healthText
	stacks, _ := s.stackRows()
	return s.toSummary(&merged, stacks, true), nil
}

func (s *AppService) audit(row *appRow, action string, options ActOptions, detail map[string]any) {
	if detail == nil {
		detail = map[string]any{}
	}
	detail["appId"] = row.ID
	hostID := row.HostID
	target := row.Name
	_ = WriteAudit(s.db, AuditEntry{
		UserID: options.UserID, HostID: &hostID, Action: action, Target: &target,
		Detail: detail, IP: options.IP,
	})
}

func assertAllowed(row *appRow, action AppAction, force, stackManaged bool) error {
	state := wire.AppState(row.State)
	switch action {
	case AppStart:
		if state == wire.AppStatePaused {
			return appConflict("APP_ALREADY_RUNNING", row.Name+" is paused. Unpause it instead.")
		}
		if state == wire.AppStateRunning || state == wire.AppStateRestarting {
			return appConflict("APP_ALREADY_RUNNING", row.Name+" is already running.")
		}
	case AppStop:
		if state == wire.AppStateExited || state == wire.AppStateDead || state == wire.AppStateCreated {
			return appConflict("APP_NOT_RUNNING", row.Name+" is not running.")
		}
	case AppPause:
		if state == wire.AppStatePaused {
			return appConflict("APP_ALREADY_PAUSED", row.Name+" is already paused.")
		}
		if state != wire.AppStateRunning {
			return appConflict("APP_NOT_RUNNING", row.Name+" is not running.")
		}
	case AppUnpause:
		if state != wire.AppStatePaused {
			return appConflict("APP_NOT_PAUSED", row.Name+" is not paused.")
		}
	case AppRemove:
		if stackManaged && !force {
			return appConflict("APP_IN_STACK", row.Name+" belongs to a stack. Remove the stack, or force it.")
		}
		if (state == wire.AppStateRunning || state == wire.AppStatePaused) && !force {
			return appConflict("APP_ALREADY_RUNNING", "Stop "+row.Name+" before removing it.")
		}
	}
	return nil
}

func (s *AppService) Logs(ctx context.Context, id string, tail int) (wire.AppLogs, error) {
	if _, err := s.requireRow(id); err != nil {
		return wire.AppLogs{}, err
	}
	lines, err := s.agent.AppLogs(ctx, id, tail)
	if err != nil {
		return wire.AppLogs{}, err
	}
	if lines == nil {
		lines = []wire.AppLogLine{}
	}
	return wire.AppLogs{Lines: lines}, nil
}

func (s *AppService) Stats(ctx context.Context, id string, metricRange wire.MetricRange) (wire.AppStats, error) {
	row, err := s.requireRow(id)
	if err != nil {
		return wire.AppStats{}, err
	}
	if row.State == string(wire.AppStateRunning) {
		if fresh, err := s.agent.AppStats(ctx, id); err == nil {
			s.mu.Lock()
			kept := append(s.recentStats[id], fresh.AppStatsNow)
			cutoff := defaultNowMs() - statKeep
			filtered := kept[:0]
			for _, entry := range kept {
				if entry.TS >= cutoff {
					filtered = append(filtered, entry)
				}
			}
			s.recentStats[id] = filtered
			s.mu.Unlock()
		}
	}
	// This route promises the last hour, so older samples stay out of the answer.
	windowStart := defaultNowMs() - 60*60*1000
	s.mu.Lock()
	samples := make([]wire.AppStatsNow, 0)
	for _, entry := range s.recentStats[id] {
		if entry.TS >= windowStart {
			samples = append(samples, entry)
		}
	}
	s.mu.Unlock()
	buckets := map[int64][]wire.AppStatsNow{}
	for _, sample := range samples {
		bucket := sample.TS / statBucket * statBucket
		buckets[bucket] = append(buckets[bucket], sample)
	}
	keys := make([]int64, 0, len(buckets))
	for key := range buckets {
		keys = append(keys, key)
	}
	sort.Slice(keys, func(i, j int) bool { return keys[i] < keys[j] })
	points := make([]wire.AppStatsPoint, 0, len(keys))
	for _, key := range keys {
		list := buckets[key]
		var cpuSum, memSum float64
		var cpuMax, memMax float64
		for i, entry := range list {
			cpuSum += entry.CPUPct
			memSum += float64(entry.MemUsed)
			if i == 0 || entry.CPUPct > cpuMax {
				cpuMax = entry.CPUPct
			}
			if i == 0 || float64(entry.MemUsed) > memMax {
				memMax = float64(entry.MemUsed)
			}
		}
		points = append(points, wire.AppStatsPoint{
			TS: key, CPUPctAvg: round1(cpuSum / float64(len(list))), CPUPctMax: round1(cpuMax),
			MemUsedAvg: float64(int64(memSum / float64(len(list)))), MemUsedMax: memMax,
		})
	}
	var current *wire.AppStatsNow
	if row.State == string(wire.AppStateRunning) && len(samples) > 0 {
		last := samples[len(samples)-1]
		current = &last
	}
	return wire.AppStats{Range: metricRange, Step: statBucket / 1000, Current: current, Points: points}, nil
}

func round1(value float64) float64 { return float64(int64(value*10+0.5)) / 10 }

// StartSync refreshes the cache at boot and then on a timer.
func (s *AppService) StartSync(ctx context.Context, interval time.Duration, onError func(error)) func() {
	run := func() {
		if err := s.Sync(ctx); err != nil && onError != nil {
			onError(err)
		}
	}
	go run()
	stop := make(chan struct{})
	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-stop:
				return
			case <-ctx.Done():
				return
			case <-ticker.C:
				run()
			}
		}
	}()
	var once sync.Once
	return func() {
		once.Do(func() {
			s.mu.Lock()
			s.stopped = true
			s.mu.Unlock()
			close(stop)
		})
	}
}

func composeServiceOf(row *appRow) *string {
	if row.LabelsJSON == nil {
		return nil
	}
	var labels map[string]string
	if err := json.Unmarshal([]byte(*row.LabelsJSON), &labels); err != nil {
		return nil
	}
	value, ok := labels["com.docker.compose.service"]
	if !ok {
		return nil
	}
	return &value
}
