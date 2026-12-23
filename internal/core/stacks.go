package core

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/srrma/sett/internal/agent/docker"
	"github.com/srrma/sett/internal/agent/fsguard"
	"github.com/srrma/sett/internal/ids"
	"github.com/srrma/sett/internal/wire"
	"gopkg.in/yaml.v3"
)

type StackAction string

const (
	StackUp      StackAction = "up"
	StackDown    StackAction = "down"
	StackRestart StackAction = "restart"
	StackPull    StackAction = "pull"
	StackUpdate  StackAction = "update"
)

type StackMeta struct {
	UserID *string
	IP     *string
}

type StackNotFound struct{ Message string }

func (e *StackNotFound) Error() string {
	if e.Message == "" {
		return "Sett does not know that stack. It may have been removed."
	}
	return e.Message
}

type StackBusy struct{ Message string }

func (e *StackBusy) Error() string {
	if e.Message == "" {
		return "That stack is already doing something. Wait a moment."
	}
	return e.Message
}

type StackExists struct{ Message string }

func (e *StackExists) Error() string { return e.Message }

type StackReadonly struct{ Message string }

func (e *StackReadonly) Error() string {
	if e.Message == "" {
		return "Adopt this stack before editing it."
	}
	return e.Message
}

type StackInvalid struct {
	Message string
	Detail  string
}

func (e *StackInvalid) Error() string { return e.Message }

type StackUnavailable struct {
	Message string
	Detail  string
}

func (e *StackUnavailable) Error() string { return e.Message }

type StackRateLimited struct{ RetryAfterSeconds int }

func (e *StackRateLimited) Error() string {
	return "Too many deploys just now. Wait a minute and try again."
}

type PortInUseError struct {
	Port     int
	Protocol string
	UsedBy   *string
}

func (e *PortInUseError) Error() string {
	if e.UsedBy != nil {
		return fmt.Sprintf("Port %d is already used by %s. Pick another port or stop that app first.", e.Port, *e.UsedBy)
	}
	return fmt.Sprintf("Port %d is already used by another program on this machine. Pick another port first.", e.Port)
}

var composeNames = []string{"compose.yaml", "compose.yml", "docker-compose.yml"}

const (
	maskValue          = "••••"
	maxStackLogLines   = 5000
	composeTimeout     = 10 * time.Minute
	composePullTimeout = 30 * time.Minute
)

var stackNameRegexp = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,62}$`)

func ValidStackName(name string) bool { return stackNameRegexp.MatchString(name) }

type PublishedPort struct {
	Port  int
	Proto string
}

// ParsePublishedPorts reads published host ports from a compose document, in
// both short and long syntax.
func ParsePublishedPorts(composeText string) ([]PublishedPort, error) {
	var root yaml.Node
	if err := yaml.Unmarshal([]byte(composeText), &root); err != nil {
		return nil, &StackInvalid{
			Message: "The compose file could not be read. Check the indentation and punctuation.",
			Detail:  err.Error(),
		}
	}
	if problem := rejectCustomTags(&root); problem != "" {
		return nil, &StackInvalid{
			Message: "The compose file uses a custom tag Sett does not allow.",
			Detail:  problem,
		}
	}
	var document struct {
		Services map[string]struct {
			Ports []any `yaml:"ports"`
		} `yaml:"services"`
	}
	if err := root.Decode(&document); err != nil {
		return nil, &StackInvalid{
			Message: "The compose file could not be read. Check the indentation and punctuation.",
			Detail:  err.Error(),
		}
	}
	ports := map[string]PublishedPort{}
	for _, service := range document.Services {
		for _, entry := range service.Ports {
			for _, parsed := range portsFromEntry(entry) {
				ports[parsed.Proto+":"+strconv.Itoa(parsed.Port)] = parsed
			}
		}
	}
	out := make([]PublishedPort, 0, len(ports))
	for _, port := range ports {
		out = append(out, port)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Port < out[j].Port })
	return out, nil
}

// rejectCustomTags walks the document and refuses a tag the compose reader
// would not understand; !reset and !override are allowed and stripped so the
// decode below sees their value.
func rejectCustomTags(node *yaml.Node) string {
	if node == nil {
		return ""
	}
	if strings.HasPrefix(node.Tag, "!") && !strings.HasPrefix(node.Tag, "!!") {
		switch node.Tag {
		case "!reset", "!override":
			switch node.Kind {
			case yaml.MappingNode:
				node.Tag = "!!map"
			case yaml.SequenceNode:
				node.Tag = "!!seq"
			default:
				node.Tag = "!!str"
			}
		default:
			return fmt.Sprintf("unsupported tag %s on line %d", node.Tag, node.Line)
		}
	}
	for _, child := range node.Content {
		if problem := rejectCustomTags(child); problem != "" {
			return problem
		}
	}
	return ""
}

func portsFromEntry(entry any) []PublishedPort {
	switch value := entry.(type) {
	case map[string]any:
		proto := normalizeProto(value["protocol"])
		switch published := value["published"].(type) {
		case int:
			if validPort(published) {
				return []PublishedPort{{Port: published, Proto: proto}}
			}
		case string:
			return expandPublished(published, proto)
		}
		return nil
	case int:
		return nil
	case string:
		text := strings.TrimSpace(value)
		proto := "tcp"
		if slash := strings.LastIndex(text, "/"); slash >= 0 {
			proto = normalizeProto(text[slash+1:])
			text = text[:slash]
		}
		parts := strings.Split(text, ":")
		if len(parts) < 2 {
			return nil
		}
		return expandPublished(parts[len(parts)-2], proto)
	default:
		return nil
	}
}

func normalizeProto(value any) string {
	if text, ok := value.(string); ok && strings.ToLower(text) == "udp" {
		return "udp"
	}
	return "tcp"
}

var portRangePattern = regexp.MustCompile(`^(\d+)(?:-(\d+))?$`)

func expandPublished(value, proto string) []PublishedPort {
	match := portRangePattern.FindStringSubmatch(strings.TrimSpace(value))
	if match == nil {
		return nil
	}
	start, err := strconv.Atoi(match[1])
	if err != nil {
		return nil
	}
	end := start
	if match[2] != "" {
		if parsed, err := strconv.Atoi(match[2]); err == nil {
			end = parsed
		}
	}
	if end < start || end-start > 256 {
		return nil
	}
	var out []PublishedPort
	for port := start; port <= end; port++ {
		if validPort(port) {
			out = append(out, PublishedPort{Port: port, Proto: proto})
		}
	}
	return out
}

func validPort(port int) bool { return port >= 1 && port <= 65535 }

// MaskEnv hides every value in a .env file, leaving keys and comments.
func MaskEnv(raw string) string {
	lines := strings.Split(raw, "\n")
	for i, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") || !strings.Contains(line, "=") {
			continue
		}
		index := strings.Index(line, "=")
		lines[i] = line[:index] + "=" + maskValue
	}
	return strings.Join(lines, "\n")
}

// MergeMaskedEnv: a masked value sent back from the editor means "keep what is
// stored".
func MergeMaskedEnv(oldRaw *string, nextRaw string) string {
	oldByKey := map[string]string{}
	if oldRaw != nil {
		for _, line := range strings.Split(*oldRaw, "\n") {
			trimmed := strings.TrimSpace(line)
			if trimmed == "" || strings.HasPrefix(trimmed, "#") || !strings.Contains(line, "=") {
				continue
			}
			index := strings.Index(line, "=")
			oldByKey[strings.TrimSpace(line[:index])] = line
		}
	}
	lines := strings.Split(nextRaw, "\n")
	for i, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") || !strings.Contains(line, "=") {
			continue
		}
		index := strings.Index(line, "=")
		key := strings.TrimSpace(line[:index])
		value := strings.TrimSpace(line[index+1:])
		if value == maskValue || value == `"`+maskValue+`"` || value == `'`+maskValue+`'` {
			if kept, ok := oldByKey[key]; ok {
				lines[i] = kept
			}
		}
	}
	return strings.Join(lines, "\n")
}

// StackService owns the directories on disk and the rows that index them.
type StackService struct {
	db        DB
	agent     AgentClient
	hostID    string
	stacksDir string
	compose   *docker.ComposeRunner
	jobs      *JobService
	onChanged func() error
	events    *EventBus

	deployLimit  int
	deployWindow time.Duration
	now          func() int64

	mu          sync.Mutex
	busy        map[string]bool
	deployTimes []int64
}

func NewStackService(db DB, agent AgentClient, hostID, stacksDir string, compose *docker.ComposeRunner, jobs *JobService, events *EventBus, onChanged func() error) *StackService {
	return &StackService{
		db: db, agent: agent, hostID: hostID, stacksDir: stacksDir, compose: compose,
		jobs: jobs, events: events, onChanged: onChanged,
		deployLimit: 3, deployWindow: time.Minute, now: defaultNowMs, busy: map[string]bool{},
	}
}

func (s *StackService) acquire(name string) (func(), error) {
	key := s.hostID + ":" + name
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.busy[key] {
		return nil, &StackBusy{}
	}
	s.busy[key] = true
	released := false
	return func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if released {
			return
		}
		released = true
		delete(s.busy, key)
	}, nil
}

func (s *StackService) assertDeployAllowed() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	current := s.now()
	for len(s.deployTimes) > 0 && current-s.deployTimes[0] >= s.deployWindow.Milliseconds() {
		s.deployTimes = s.deployTimes[1:]
	}
	if len(s.deployTimes) >= s.deployLimit {
		oldest := s.deployTimes[0]
		retry := max(1, int((s.deployWindow.Milliseconds()-(current-oldest)+999)/1000))
		return &StackRateLimited{RetryAfterSeconds: retry}
	}
	return nil
}

func (s *StackService) recordDeploy() error {
	if err := s.assertDeployAllowed(); err != nil {
		return err
	}
	s.mu.Lock()
	s.deployTimes = append(s.deployTimes, s.now())
	s.mu.Unlock()
	return nil
}

func (s *StackService) root() (string, error) {
	if err := os.MkdirAll(s.stacksDir, 0o755); err != nil {
		return "", err
	}
	return filepath.EvalSymlinks(s.stacksDir)
}

func (s *StackService) rows() ([]*stackRow, error) {
	rows, err := s.db.Query(`SELECT id, host_id, name, path, compose_file, env_file, source, managed, created_at, updated_at FROM stacks WHERE host_id = ?`, s.hostID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []*stackRow
	for rows.Next() {
		row, err := scanStack(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, row)
	}
	return out, rows.Err()
}

func (s *StackService) requireRow(id string) (*stackRow, error) {
	row := s.db.QueryRow(`SELECT id, host_id, name, path, compose_file, env_file, source, managed, created_at, updated_at FROM stacks WHERE id = ?`, id)
	stack, err := scanStack(row)
	if err == sql.ErrNoRows || stack == nil {
		return nil, &StackNotFound{}
	}
	return stack, err
}

func (s *StackService) reconcileFromDisk() {
	rootDir, err := s.root()
	if err != nil {
		return
	}
	entries, err := os.ReadDir(rootDir)
	if err != nil {
		return
	}
	rows, err := s.rows()
	if err != nil {
		return
	}
	existing := map[string]*stackRow{}
	for _, row := range rows {
		existing[row.Name] = row
	}
	for _, entry := range entries {
		if !entry.IsDir() || !ValidStackName(entry.Name()) {
			continue
		}
		dir := filepath.Join(rootDir, entry.Name())
		real, err := filepath.EvalSymlinks(dir)
		if err != nil || real != dir {
			continue
		}
		composeName := ""
		for _, name := range composeNames {
			if info, err := os.Stat(filepath.Join(dir, name)); err == nil && info.Mode().IsRegular() {
				composeName = name
				break
			}
		}
		if composeName == "" || existing[entry.Name()] != nil {
			continue
		}
		timestamp := s.now()
		envFile := any(nil)
		if _, err := os.Stat(filepath.Join(dir, ".env")); err == nil {
			envFile = ".env"
		}
		if _, err := s.db.Exec(
			`INSERT INTO stacks (id, host_id, name, path, compose_file, env_file, source, managed, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, 'sett', 1, ?, ?)`,
			ids.NewID(), s.hostID, entry.Name(), dir, composeName, envFile, timestamp, timestamp,
		); err == nil {
			existing[entry.Name()] = &stackRow{Name: entry.Name()}
		}
	}
}

func (s *StackService) actualComposeName(row *stackRow) string {
	if row.ComposeFile != "" && safeExists(filepath.Join(row.Path, row.ComposeFile)) {
		return row.ComposeFile
	}
	for _, name := range composeNames {
		if safeExists(filepath.Join(row.Path, name)) {
			return name
		}
	}
	if row.ComposeFile != "" {
		return row.ComposeFile
	}
	return "compose.yaml"
}

func safeExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular()
}

func isDirectory(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}

// readStackText reads one file inside a stack folder through the path guard.
func readStackText(stackPath, filename string) (string, bool) {
	if filename == "" || !isDirectory(stackPath) {
		return "", false
	}
	scope, err := fsguard.OpenScope(stackPath)
	if err != nil {
		return "", false
	}
	defer scope.Close()
	name, err := fsguard.ValidateRelPath(filename)
	if err != nil {
		return "", false
	}
	data, err := scope.OS().ReadFile(name)
	if err != nil {
		return "", false
	}
	return string(data), true
}

func (s *StackService) composeSpec(row *stackRow) docker.ComposeSpec {
	composeName := s.actualComposeName(row)
	spec := docker.ComposeSpec{
		StackName: row.Name, StackDir: row.Path,
		ComposeFile: filepath.Join(row.Path, composeName),
	}
	if safeExists(filepath.Join(row.Path, ".env")) {
		spec.EnvFile = filepath.Join(row.Path, ".env")
	}
	return spec
}

type childApp struct {
	ID     string
	Name   string
	State  string
	Health string
	Image  string
	Labels *string
}

func (s *StackService) stackApps(stackID string) ([]childApp, error) {
	rows, err := s.db.Query(`SELECT id, name, state, COALESCE(health, 'none'), image, labels_json FROM apps WHERE stack_id = ?`, stackID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []childApp
	for rows.Next() {
		var app childApp
		if err := rows.Scan(&app.ID, &app.Name, &app.State, &app.Health, &app.Image, &app.Labels); err != nil {
			return nil, err
		}
		out = append(out, app)
	}
	return out, rows.Err()
}

func serviceName(app childApp) string {
	var labels map[string]string
	if app.Labels != nil {
		_ = json.Unmarshal([]byte(*app.Labels), &labels)
	}
	if name := labels["com.docker.compose.service"]; name != "" {
		return name
	}
	return app.Name
}

func (s *StackService) toSummary(row *stackRow) (wire.StackSummary, error) {
	children, err := s.stackApps(row.ID)
	if err != nil {
		return wire.StackSummary{}, err
	}
	return summarizeStack(row, children), nil
}

// summarizeStack is the one mapping from a row and its app rows to the page's
// summary, shared by the local and the remote stack services.
func summarizeStack(row *stackRow, children []childApp) wire.StackSummary {
	services := map[string]*wire.StackService{}
	var order []string
	running := 0
	for _, app := range children {
		if app.State == string(wire.AppStateRunning) {
			running++
		}
		name := serviceName(app)
		state := wire.AppState(app.State)
		image := app.Image
		appID := app.ID
		current := services[name]
		if current == nil {
			services[name] = &wire.StackService{Name: name, AppID: &appID, State: &state, Image: &image}
			order = append(order, name)
		} else if state == wire.AppStateRunning {
			current.State = &state
			current.AppID = &appID
			current.Image = &image
		}
	}
	list := make([]wire.StackService, 0, len(order))
	for _, name := range order {
		list = append(list, *services[name])
	}
	return wire.StackSummary{
		ID: row.ID, HostID: row.HostID, Name: row.Name, Path: row.Path,
		ComposeFile: row.ComposeFile, Source: wire.StackSource(row.Source),
		Managed: row.Managed, Editable: row.Managed, Services: list,
		Running: running, Total: len(children), CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt,
	}
}

func (s *StackService) toDetail(row *stackRow) (wire.StackDetail, error) {
	summary, err := s.toSummary(row)
	if err != nil {
		return wire.StackDetail{}, err
	}
	composeText, _ := readStackText(row.Path, s.actualComposeName(row))
	rawEnv, hasEnv := readStackText(row.Path, ".env")
	detail := wire.StackDetail{StackSummary: summary, Compose: composeText}
	if hasEnv {
		masked := MaskEnv(rawEnv)
		detail.Env = &masked
	}
	return detail, nil
}

func (s *StackService) audit(action, target string, meta StackMeta, detail map[string]any) {
	hostID := s.hostID
	_ = WriteAudit(s.db, AuditEntry{
		UserID: meta.UserID, HostID: &hostID, Action: action, Target: &target, Detail: detail, IP: meta.IP,
	})
}

func (s *StackService) List(ctx context.Context) ([]wire.StackSummary, error) {
	s.reconcileFromDisk()
	rows, err := s.rows()
	if err != nil {
		return nil, err
	}
	out := make([]wire.StackSummary, 0, len(rows))
	for _, row := range rows {
		summary, err := s.toSummary(row)
		if err != nil {
			return nil, err
		}
		out = append(out, summary)
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func (s *StackService) Find(id string) (wire.StackSummary, error) {
	row, err := s.requireRow(id)
	if err != nil {
		return wire.StackSummary{}, err
	}
	return s.toSummary(row)
}

func (s *StackService) Detail(ctx context.Context, id string) (wire.StackDetail, error) {
	row, err := s.requireRow(id)
	if err != nil {
		return wire.StackDetail{}, err
	}
	return s.toDetail(row)
}

func (s *StackService) checkPorts(ctx context.Context, ports []PublishedPort, stackName string) error {
	if len(ports) == 0 {
		return nil
	}
	ownPorts := map[string]bool{}
	if apps, err := s.agent.ListApps(ctx); err == nil {
		for _, app := range apps {
			if app.Labels["com.docker.compose.project"] != stackName {
				continue
			}
			for _, port := range app.Ports {
				if port.PublicPort != nil {
					ownPorts[port.Type+":"+strconv.Itoa(*port.PublicPort)] = true
				}
			}
		}
	}
	type used struct {
		port   int
		proto  string
		usedBy *string
	}
	usedPorts := map[string]used{}
	if listening, err := s.agent.ListeningPorts(ctx); err == nil {
		for _, entry := range listening {
			usedPorts[entry.Proto+":"+strconv.Itoa(entry.Port)] = used{port: entry.Port, proto: entry.Proto}
		}
	}
	if apps, err := s.agent.ListApps(ctx); err == nil {
		for _, app := range apps {
			for _, port := range app.Ports {
				if port.PublicPort == nil {
					continue
				}
				owner := app.Name + " (app)"
				usedPorts[port.Type+":"+strconv.Itoa(*port.PublicPort)] = used{
					port: *port.PublicPort, proto: port.Type, usedBy: &owner,
				}
			}
		}
	}
	for _, wanted := range ports {
		key := wanted.Proto + ":" + strconv.Itoa(wanted.Port)
		if ownPorts[key] {
			continue
		}
		if found, ok := usedPorts[key]; ok {
			return &PortInUseError{Port: wanted.Port, Protocol: wanted.Proto, UsedBy: found.usedBy}
		}
	}
	return nil
}

func actionLabel(action string) string {
	switch action {
	case "deploy", "up":
		return "starting"
	case "down":
		return "stopping"
	case "restart":
		return "restarting"
	case "pull":
		return "downloading its images"
	case "update":
		return "updating"
	}
	return action
}

func (s *StackService) runCompose(ctx context.Context, row *stackRow, action string, jobCtx *JobContext) error {
	spec := s.composeSpec(row)
	if !safeExists(spec.ComposeFile) {
		return &StackInvalid{Message: "The compose file could not be found in this stack folder."}
	}
	run := func(verb []string, timeout time.Duration) error {
		spec.OnOutput = func(line string) { jobCtx.Line(line) }
		result := s.compose.Run(ctx, spec, verb, timeout)
		if !result.OK {
			if result.Output != "" {
				jobCtx.Line(result.Output)
			}
			if result.Error != "" {
				jobCtx.Line(result.Error)
			}
			message := fmt.Sprintf("The stack could not finish %s. Open the log for the details.", actionLabel(action))
			if result.TimedOut {
				message = fmt.Sprintf("The stack did not finish %s because Docker took too long.", actionLabel(action))
			}
			return &StackInvalid{Message: message, Detail: result.Output}
		}
		return nil
	}
	jobCtx.Progress(0.05)
	switch action {
	case "deploy", "up":
		if err := run([]string{"up", "-d"}, composeTimeout); err != nil {
			return err
		}
		jobCtx.Progress(0.95)
	case "down":
		if err := run([]string{"down", "--remove-orphans"}, composeTimeout); err != nil {
			return err
		}
		jobCtx.Progress(0.95)
	case "restart":
		if err := run([]string{"restart"}, composeTimeout); err != nil {
			return err
		}
		jobCtx.Progress(0.95)
	case "pull":
		if err := run([]string{"pull"}, composePullTimeout); err != nil {
			return err
		}
		jobCtx.Progress(0.95)
	case "update":
		jobCtx.Progress(0.1)
		if err := run([]string{"pull"}, composePullTimeout); err != nil {
			return err
		}
		jobCtx.Progress(0.6)
		if err := run([]string{"up", "-d"}, composeTimeout); err != nil {
			return err
		}
		jobCtx.Progress(0.95)
	}
	return nil
}

func (s *StackService) startJob(ctx context.Context, row *stackRow, action string, meta StackMeta, release func()) wire.Job {
	kind := "stack." + action
	if action == "deploy" {
		kind = "stack.deploy"
	}
	// The compose work outlives the HTTP request that asked for it: the job
	// runs until it finishes, not until the browser stops waiting.
	jobBase := context.WithoutCancel(ctx)
	return s.jobs.Run(kind, func(jobCtx *JobContext) (map[string]any, error) {
		defer release()
		if err := s.runCompose(jobBase, row, action, jobCtx); err != nil {
			return nil, err
		}
		if _, err := s.db.Exec(`UPDATE stacks SET updated_at = ? WHERE id = ?`, s.now(), row.ID); err != nil {
			return nil, err
		}
		if s.onChanged != nil {
			if err := s.onChanged(); err != nil {
				jobCtx.Line("The stack action finished, but refreshing the app list failed: " + err.Error())
			}
		}
		s.audit("stack."+action, row.Name, meta, map[string]any{"stackId": row.ID})
		return map[string]any{"stackId": row.ID}, nil
	})
}

func (s *StackService) validateFiles(ctx context.Context, stackName, dir, composeFile string, envFile string) error {
	result := s.compose.Validate(ctx, docker.ComposeSpec{
		StackName: stackName, StackDir: dir, ComposeFile: composeFile, EnvFile: envFile,
	})
	if result.OK {
		return nil
	}
	if result.ExitCode == nil && (strings.Contains(result.Error, "ENOENT") || strings.Contains(result.Error, "spawn")) {
		return &StackUnavailable{Message: "Docker is not answering on this machine.", Detail: result.Error}
	}
	return &StackInvalid{
		Message: "The compose file is not valid. Check the indentation, images and ports, then try again.",
		Detail:  result.Output + result.Error,
	}
}

type StackCreateInput struct {
	Name    string
	Compose string
	Env     *string
	Start   *bool
}

func (s *StackService) Create(ctx context.Context, input StackCreateInput, meta StackMeta) (wire.StackDetail, *string, error) {
	if !ValidStackName(input.Name) {
		return wire.StackDetail{}, nil, &StackInvalid{
			Message: "Use a stack name with lowercase letters, numbers, dashes or underscores.",
		}
	}
	name := input.Name
	release, err := s.acquire(name)
	if err != nil {
		return wire.StackDetail{}, nil, err
	}
	keepLock := false
	defer func() {
		if !keepLock {
			release()
		}
	}()
	rows, err := s.rows()
	if err != nil {
		return wire.StackDetail{}, nil, err
	}
	for _, row := range rows {
		if row.Name == name {
			return wire.StackDetail{}, nil, &StackExists{Message: "A stack called " + name + " already exists."}
		}
	}
	rootDir, err := s.root()
	if err != nil {
		return wire.StackDetail{}, nil, err
	}
	finalDir := filepath.Join(rootDir, name)
	if _, err := os.Stat(finalDir); err == nil {
		return wire.StackDetail{}, nil, &StackExists{Message: "A folder for " + name + " already exists."}
	}
	ports, err := ParsePublishedPorts(input.Compose)
	if err != nil {
		return wire.StackDetail{}, nil, err
	}
	if err := s.checkPorts(ctx, ports, name); err != nil {
		return wire.StackDetail{}, nil, err
	}
	start := input.Start == nil || *input.Start
	if start {
		if err := s.assertDeployAllowed(); err != nil {
			return wire.StackDetail{}, nil, err
		}
	}
	tempDir := filepath.Join(rootDir, ".sett-tmp-"+randomHexToken(6))
	if err := os.Mkdir(tempDir, 0o755); err != nil {
		return wire.StackDetail{}, nil, err
	}
	defer os.RemoveAll(tempDir)
	tempCompose := filepath.Join(tempDir, "compose.yaml")
	if err := os.WriteFile(tempCompose, []byte(input.Compose), 0o644); err != nil {
		return wire.StackDetail{}, nil, err
	}
	tempEnv := ""
	if input.Env != nil && *input.Env != "" {
		tempEnv = filepath.Join(tempDir, ".env")
		if err := os.WriteFile(tempEnv, []byte(*input.Env), 0o600); err != nil {
			return wire.StackDetail{}, nil, err
		}
	}
	if err := s.validateFiles(ctx, name, tempDir, tempCompose, tempEnv); err != nil {
		return wire.StackDetail{}, nil, err
	}
	if _, err := os.Stat(finalDir); err == nil {
		return wire.StackDetail{}, nil, &StackExists{Message: "A folder for " + name + " already exists."}
	}
	if start {
		if err := s.recordDeploy(); err != nil {
			return wire.StackDetail{}, nil, err
		}
	}
	if err := os.Rename(tempDir, finalDir); err != nil {
		return wire.StackDetail{}, nil, err
	}
	timestamp := s.now()
	row := &stackRow{
		ID: ids.NewID(), HostID: s.hostID, Name: name, Path: finalDir, ComposeFile: "compose.yaml",
		Source: "sett", Managed: true, CreatedAt: timestamp, UpdatedAt: timestamp,
	}
	var envFile any
	if input.Env != nil && *input.Env != "" {
		envFile = ".env"
	}
	if _, err := s.db.Exec(
		`INSERT INTO stacks (id, host_id, name, path, compose_file, env_file, source, managed, created_at, updated_at)
		 VALUES (?, ?, ?, ?, 'compose.yaml', ?, 'sett', 1, ?, ?)`,
		row.ID, s.hostID, name, finalDir, envFile, timestamp, timestamp,
	); err != nil {
		return wire.StackDetail{}, nil, err
	}
	s.audit("stack.create", name, meta, map[string]any{"stackId": row.ID})
	detail, err := s.toDetail(row)
	if err != nil {
		return wire.StackDetail{}, nil, err
	}
	var jobID *string
	if start {
		keepLock = true
		job := s.startJob(ctx, row, "deploy", meta, release)
		jobID = &job.ID
	}
	return detail, jobID, nil
}

func (s *StackService) Update(ctx context.Context, id string, composeText, envText *string, meta StackMeta) (wire.StackDetail, error) {
	row, err := s.requireRow(id)
	if err != nil {
		return wire.StackDetail{}, err
	}
	if !row.Managed {
		return wire.StackDetail{}, &StackReadonly{}
	}
	release, err := s.acquire(row.Name)
	if err != nil {
		return wire.StackDetail{}, err
	}
	defer release()
	rootDir, err := filepath.EvalSymlinks(row.Path)
	if err != nil || !isDirectory(rootDir) {
		return wire.StackDetail{}, &StackInvalid{Message: "The stack folder could not be found."}
	}
	composeName := s.actualComposeName(row)
	if composeText == nil && envText == nil {
		return s.toDetail(row)
	}
	if composeText != nil {
		ports, err := ParsePublishedPorts(*composeText)
		if err != nil {
			return wire.StackDetail{}, err
		}
		if err := s.checkPorts(ctx, ports, row.Name); err != nil {
			return wire.StackDetail{}, err
		}
	}
	existingEnv, _ := readStackText(row.Path, ".env")
	suffix := randomHexToken(4)
	composeRel := "." + composeName + ".sett-tmp-" + suffix
	envRel := ".env.sett-tmp-" + suffix
	scope, err := fsguard.OpenScope(rootDir)
	if err != nil {
		return wire.StackDetail{}, err
	}
	defer scope.Close()
	validateCompose := filepath.Join(rootDir, composeName)
	validateEnv := ""
	if safeExists(filepath.Join(rootDir, ".env")) {
		validateEnv = filepath.Join(rootDir, ".env")
	}
	var composeTmp, envTmp string
	defer func() {
		for _, tmp := range []string{composeTmp, envTmp} {
			if tmp != "" {
				_ = scope.OS().Remove(tmp)
			}
		}
	}()
	if composeText != nil {
		if _, err := fsguard.ValidateRelPath(composeRel); err != nil {
			return wire.StackDetail{}, err
		}
		composeTmp = composeRel
		if err := scope.OS().WriteFile(composeTmp, []byte(*composeText), 0o644); err != nil {
			return wire.StackDetail{}, err
		}
		validateCompose = filepath.Join(rootDir, composeRel)
	}
	if envText != nil {
		var existing *string
		if existingEnv != "" {
			existing = &existingEnv
		}
		merged := MergeMaskedEnv(existing, *envText)
		if _, err := fsguard.ValidateRelPath(envRel); err != nil {
			return wire.StackDetail{}, err
		}
		envTmp = envRel
		if err := scope.OS().WriteFile(envTmp, []byte(merged), 0o600); err != nil {
			return wire.StackDetail{}, err
		}
		if merged != "" {
			validateEnv = filepath.Join(rootDir, envRel)
		} else {
			validateEnv = ""
		}
	}
	if err := s.validateFiles(ctx, row.Name, rootDir, validateCompose, validateEnv); err != nil {
		return wire.StackDetail{}, err
	}
	if composeTmp != "" {
		if err := scope.OS().Rename(composeTmp, composeName); err != nil {
			return wire.StackDetail{}, err
		}
		composeTmp = ""
	}
	if envText != nil {
		if *envText == "" {
			_ = scope.OS().Remove(".env")
			if envTmp != "" {
				_ = scope.OS().Remove(envTmp)
				envTmp = ""
			}
		} else if envTmp != "" {
			if err := scope.OS().Rename(envTmp, ".env"); err != nil {
				return wire.StackDetail{}, err
			}
			envTmp = ""
		}
	}
	var envFile any
	if safeExists(filepath.Join(rootDir, ".env")) {
		envFile = ".env"
	}
	if _, err := s.db.Exec(`UPDATE stacks SET env_file = ?, updated_at = ? WHERE id = ?`, envFile, s.now(), row.ID); err != nil {
		return wire.StackDetail{}, err
	}
	s.audit("stack.update", row.Name, meta, map[string]any{"stackId": row.ID})
	updated, err := s.requireRow(row.ID)
	if err != nil {
		return wire.StackDetail{}, err
	}
	return s.toDetail(updated)
}

func (s *StackService) Adopt(ctx context.Context, id string, meta StackMeta) (wire.StackDetail, error) {
	row, err := s.requireRow(id)
	if err != nil {
		return wire.StackDetail{}, err
	}
	release, err := s.acquire(row.Name)
	if err != nil {
		return wire.StackDetail{}, err
	}
	defer release()
	if !row.Managed {
		if row.Path == "" || !isDirectory(row.Path) {
			return wire.StackDetail{}, &StackInvalid{Message: "The stack folder could not be found."}
		}
		if _, err := s.db.Exec(`UPDATE stacks SET managed = 1, updated_at = ? WHERE id = ?`, s.now(), row.ID); err != nil {
			return wire.StackDetail{}, err
		}
		s.audit("stack.adopt", row.Name, meta, map[string]any{"stackId": row.ID, "path": row.Path})
	}
	updated, err := s.requireRow(row.ID)
	if err != nil {
		return wire.StackDetail{}, err
	}
	return s.toDetail(updated)
}

func (s *StackService) Action(ctx context.Context, id string, action StackAction, meta StackMeta, confirm bool) (wire.Job, error) {
	row, err := s.requireRow(id)
	if err != nil {
		return wire.Job{}, err
	}
	if action == StackDown && !confirm {
		return wire.Job{}, &StackInvalid{Message: "Stopping a stack must be confirmed."}
	}
	release, err := s.acquire(row.Name)
	if err != nil {
		return wire.Job{}, err
	}
	keepLock := false
	defer func() {
		if !keepLock {
			release()
		}
	}()
	if action == StackUp || action == StackUpdate {
		text, ok := readStackText(row.Path, s.actualComposeName(row))
		if !ok {
			return wire.Job{}, &StackInvalid{Message: "The compose file could not be found in this stack folder."}
		}
		ports, err := ParsePublishedPorts(text)
		if err != nil {
			return wire.Job{}, err
		}
		if action == StackUp {
			if err := s.checkPorts(ctx, ports, row.Name); err != nil {
				return wire.Job{}, err
			}
		}
		if err := s.assertDeployAllowed(); err != nil {
			return wire.Job{}, err
		}
	}
	if action == StackUp || action == StackUpdate {
		if err := s.recordDeploy(); err != nil {
			return wire.Job{}, err
		}
	}
	job := s.startJob(ctx, row, string(action), meta, release)
	keepLock = true
	return job, nil
}

// ActionNow is the same compose action, but waits for it: a restore must not
// unpack over a running server.
func (s *StackService) ActionNow(ctx context.Context, id string, action StackAction, meta StackMeta) error {
	row, err := s.requireRow(id)
	if err != nil {
		return err
	}
	release, err := s.acquire(row.Name)
	if err != nil {
		return err
	}
	defer release()
	quiet := &JobContext{Line: func(string) {}, Progress: func(float64) {}}
	if err := s.runCompose(ctx, row, string(action), quiet); err != nil {
		return err
	}
	if _, err := s.db.Exec(`UPDATE stacks SET updated_at = ? WHERE id = ?`, s.now(), row.ID); err != nil {
		return err
	}
	if s.onChanged != nil {
		_ = s.onChanged()
	}
	s.audit("stack."+string(action), row.Name, meta, map[string]any{"stackId": row.ID})
	return nil
}

var serviceNamePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$`)

func (s *StackService) UpdateService(ctx context.Context, id, service string, meta StackMeta) (wire.Job, error) {
	row, err := s.requireRow(id)
	if err != nil {
		return wire.Job{}, err
	}
	if !serviceNamePattern.MatchString(service) {
		return wire.Job{}, &StackInvalid{Message: "That service name is not usable."}
	}
	release, err := s.acquire(row.Name)
	if err != nil {
		return wire.Job{}, err
	}
	jobBase := context.WithoutCancel(ctx)
	job := s.jobs.Run("stack.update-service", func(jobCtx *JobContext) (map[string]any, error) {
		defer release()
		spec := s.composeSpec(row)
		jobCtx.Line("Downloading the newest image for " + service)
		pull := s.compose.Run(jobBase, spec, []string{"pull", service}, composePullTimeout)
		if !pull.OK {
			return nil, &StackInvalid{Message: "The newest image could not be downloaded.", Detail: pull.Output + pull.Error}
		}
		jobCtx.Progress(0.6)
		up := s.compose.Run(jobBase, spec, []string{"up", "-d", service}, composeTimeout)
		if !up.OK {
			return nil, &StackInvalid{Message: "The app could not be recreated with the newest image.", Detail: up.Output + up.Error}
		}
		jobCtx.Progress(1)
		if _, err := s.db.Exec(`UPDATE stacks SET updated_at = ? WHERE id = ?`, s.now(), row.ID); err != nil {
			return nil, err
		}
		if s.onChanged != nil {
			_ = s.onChanged()
		}
		s.audit("stack.update", row.Name, meta, map[string]any{"stackId": row.ID, "service": service})
		return map[string]any{"stackId": row.ID, "service": service}, nil
	})
	return job, nil
}

func (s *StackService) Remove(ctx context.Context, id string, deleteFiles, eraseFiles bool, meta StackMeta) error {
	row, err := s.requireRow(id)
	if err != nil {
		return err
	}
	// Checked before anything is stopped or deleted: the erase path may
	// only destroy a folder Sett itself made, under its own stacks root.
	if eraseFiles {
		if !row.Managed {
			return &StackInvalid{Message: "Adopt this stack before erasing it."}
		}
		root, rootErr := s.root()
		path, pathErr := filepath.EvalSymlinks(row.Path)
		if rootErr != nil || pathErr != nil ||
			!(path == root || strings.HasPrefix(path, root+string(filepath.Separator))) {
			return &StackInvalid{Message: "Only a stack Sett created can be erased."}
		}
	}
	release, err := s.acquire(row.Name)
	if err != nil {
		return err
	}
	defer release()
	composeName := s.actualComposeName(row)
	if safeExists(filepath.Join(row.Path, composeName)) {
		spec := s.composeSpec(row)
		result := s.compose.Run(ctx, spec, []string{"down", "--remove-orphans"}, composeTimeout)
		if !result.OK {
			if result.ExitCode == nil && (strings.Contains(result.Error, "ENOENT") || strings.Contains(result.Error, "spawn")) {
				return &StackUnavailable{Message: "Docker is not answering on this machine.", Detail: result.Error}
			}
			return &StackInvalid{Message: "The stack could not be stopped, so it was not deleted.", Detail: result.Output + result.Error}
		}
	}
	if _, err := s.db.Exec(`DELETE FROM stacks WHERE id = ?`, row.ID); err != nil {
		return err
	}
	if s.onChanged != nil {
		_ = s.onChanged()
	}
	if eraseFiles {
		// The explicit choice behind the toggle: the folder and everything
		// bind-mounted under it goes.
		if err := os.RemoveAll(row.Path); err != nil {
			return err
		}
	} else if deleteFiles {
		scope, err := fsguard.OpenScope(row.Path)
		if err == nil {
			for _, file := range []string{composeName, ".env"} {
				if _, err := fsguard.ValidateRelPath(file); err == nil {
					_ = scope.OS().Remove(file)
				}
			}
			scope.Close()
		}
		// Data files or other user files are kept on purpose; only an empty
		// folder goes.
		_ = os.Remove(row.Path)
	}
	s.audit("stack.remove", row.Name, meta, map[string]any{
		"stackId": row.ID, "deleteFiles": deleteFiles, "eraseFiles": eraseFiles,
	})
	return nil
}

func (s *StackService) Logs(ctx context.Context, id string, tail int) (wire.StackLogs, error) {
	row, err := s.requireRow(id)
	if err != nil {
		return wire.StackLogs{}, err
	}
	limit := min(maxStackLogLines, max(1, tail))
	children, err := s.stackApps(row.ID)
	if err != nil {
		return wire.StackLogs{}, err
	}
	merged := []wire.StackLogLine{}
	for _, child := range children {
		service := serviceName(child)
		lines, err := s.agent.AppLogs(ctx, child.ID, limit)
		if err != nil {
			// A container that vanished mid-read simply contributes nothing.
			continue
		}
		for _, line := range lines {
			merged = append(merged, wire.StackLogLine{Service: service, Stream: line.Stream, Text: line.Text})
		}
	}
	if len(merged) > limit {
		merged = merged[len(merged)-limit:]
	}
	return wire.StackLogs{Lines: merged}, nil
}

func randomHexToken(size int) string {
	buf := make([]byte, size)
	if _, err := rand.Read(buf); err != nil {
		panic(err)
	}
	return hex.EncodeToString(buf)
}
