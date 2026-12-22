package core

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/srrma/hearth/internal/ids"
	"github.com/srrma/hearth/internal/wire"
)

type MonitorMeta struct {
	UserID *string
	IP     *string
}

type ProbeResult struct {
	OK        bool
	LatencyMs int64
	Message   string
}

type MonitorNotFound struct{}

func (e *MonitorNotFound) Error() string {
	return "That monitor is not here. It may have been removed."
}

type MonitorInvalid struct{ Message string }

func (e *MonitorInvalid) Error() string { return e.Message }

// FlapCount: two failures make it down, two successes make it up again.
const FlapCount = 2

type ProbeOptions struct {
	Agent     AgentClient
	TimeoutMs int
}

func probe(ctx context.Context, kind wire.MonitorKind, target string, options ProbeOptions) ProbeResult {
	timeout := time.Duration(options.TimeoutMs) * time.Millisecond
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	started := time.Now()
	elapsed := func() int64 { return time.Since(started).Milliseconds() }

	switch kind {
	case wire.MonitorHTTP:
		probeCtx, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		request, err := http.NewRequestWithContext(probeCtx, http.MethodGet, target, nil)
		if err != nil {
			return ProbeResult{Message: err.Error()}
		}
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			return ProbeResult{LatencyMs: elapsed(), Message: err.Error()}
		}
		response.Body.Close()
		ok := response.StatusCode >= 200 && response.StatusCode < 400
		result := ProbeResult{OK: ok, LatencyMs: elapsed()}
		if !ok {
			result.Message = fmt.Sprintf("The page answered %d.", response.StatusCode)
		}
		return result
	case wire.MonitorTCP:
		host, portText, ok := strings.Cut(target, ":")
		port, err := strconv.Atoi(portText)
		if !ok || err != nil || port < 1 || port > 65535 {
			return ProbeResult{Message: "The address must be host:port."}
		}
		conn, err := net.DialTimeout("tcp", net.JoinHostPort(host, strconv.Itoa(port)), timeout)
		if err != nil {
			return ProbeResult{LatencyMs: elapsed(), Message: err.Error()}
		}
		conn.Close()
		return ProbeResult{OK: true, LatencyMs: elapsed()}
	case wire.MonitorPing:
		// ping is the one probe the platform does not give us; the flags differ
		// between GNU ping (Linux) and BSD ping (macOS).
		args := []string{"-c", "1", "-W", strconv.Itoa(max(1, int(timeout/time.Second)))}
		if runtime.GOOS == "darwin" {
			args = []string{"-c", "1", "-W", strconv.Itoa(max(1, int(timeout.Milliseconds())))}
		}
		pingCtx, cancel := context.WithTimeout(ctx, timeout+2*time.Second)
		defer cancel()
		// An argument array, never a shell string.
		out, err := exec.CommandContext(pingCtx, "ping", append(args, target)...).CombinedOutput()
		if err != nil {
			message := strings.TrimSpace(string(out))
			if message == "" {
				message = err.Error()
			}
			return ProbeResult{LatencyMs: elapsed(), Message: message}
		}
		return ProbeResult{OK: true, LatencyMs: elapsed()}
	default: // docker: the target is an app id, and "up" means its container runs.
		if options.Agent == nil {
			return ProbeResult{Message: "The machine is not reachable."}
		}
		detail, err := options.Agent.InspectApp(ctx, target)
		if err != nil {
			return ProbeResult{LatencyMs: elapsed(), Message: err.Error()}
		}
		result := ProbeResult{OK: detail.State == wire.AppStateRunning, LatencyMs: elapsed()}
		if !result.OK {
			result.Message = "The app is " + string(detail.State) + "."
		}
		return result
	}
}

type monitorRow struct {
	ID                   string
	HostID               string
	Name                 string
	Kind                 string
	Target               string
	IntervalS            int
	Retries              int
	TimeoutMs            int
	Enabled              bool
	Status               string
	ConsecutiveFailures  int
	ConsecutiveSuccesses int
	LatencyMs            *int64
	LastCheckedAt        *int64
	LastError            *string
	CreatedAt            int64
}

const monitorColumns = `id, host_id, name, kind, target, interval_s, retries, timeout_ms,
	enabled, status, consecutive_failures, consecutive_successes, latency_ms,
	last_checked_at, last_error, created_at`

func scanMonitor(row rowScanner) (*monitorRow, error) {
	var (
		monitor              monitorRow
		latency, lastChecked sql.NullInt64
		lastError            sql.NullString
		enabled              int
	)
	err := row.Scan(&monitor.ID, &monitor.HostID, &monitor.Name, &monitor.Kind, &monitor.Target,
		&monitor.IntervalS, &monitor.Retries, &monitor.TimeoutMs, &enabled, &monitor.Status,
		&monitor.ConsecutiveFailures, &monitor.ConsecutiveSuccesses, &latency, &lastChecked,
		&lastError, &monitor.CreatedAt)
	if err != nil {
		return nil, err
	}
	monitor.Enabled = enabled == 1
	monitor.LatencyMs = i64Ptr(latency)
	monitor.LastCheckedAt = i64Ptr(lastChecked)
	monitor.LastError = strPtr(lastError)
	return &monitor, nil
}

func monitorToWire(row *monitorRow) wire.Monitor {
	return wire.Monitor{
		ID: row.ID, HostID: row.HostID, Name: row.Name, Kind: wire.MonitorKind(row.Kind),
		Target: row.Target, IntervalS: row.IntervalS, Retries: row.Retries,
		TimeoutMs: row.TimeoutMs, Enabled: row.Enabled, Status: wire.MonitorStatus(row.Status),
		LatencyMs: row.LatencyMs, LastCheckedAt: row.LastCheckedAt, LastError: row.LastError,
		CreatedAt: row.CreatedAt,
	}
}

type MonitorService struct {
	db            DB
	hostID        string
	agent         AgentClient
	notifications *NotificationService
	now           func() int64
	runProbe      func(ctx context.Context, kind wire.MonitorKind, target string, timeoutMs int) ProbeResult

	mu   sync.Mutex
	busy map[string]bool
}

func NewMonitorService(db DB, hostID string, agent AgentClient, notifications *NotificationService, now func() int64) *MonitorService {
	if now == nil {
		now = defaultNowMs
	}
	service := &MonitorService{
		db: db, hostID: hostID, agent: agent, notifications: notifications, now: now, busy: map[string]bool{},
	}
	service.runProbe = func(ctx context.Context, kind wire.MonitorKind, target string, timeoutMs int) ProbeResult {
		return probe(ctx, kind, target, ProbeOptions{Agent: agent, TimeoutMs: timeoutMs})
	}
	return service
}

func (s *MonitorService) rowOf(id string) (*monitorRow, error) {
	row := s.db.QueryRow(`SELECT `+monitorColumns+` FROM monitors WHERE id = ?`, id)
	monitor, err := scanMonitor(row)
	if err == sql.ErrNoRows || monitor == nil {
		return nil, &MonitorNotFound{}
	}
	return monitor, err
}

func (s *MonitorService) validateTarget(kind wire.MonitorKind, target string) error {
	switch kind {
	case wire.MonitorHTTP:
		parsed, err := url.Parse(target)
		if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") {
			return &MonitorInvalid{Message: "A web check needs a full address starting with http:// or https://."}
		}
	case wire.MonitorTCP:
		host, portText, ok := strings.Cut(target, ":")
		port, err := strconv.Atoi(portText)
		if !ok || host == "" || err != nil || port < 1 || port > 65535 {
			return &MonitorInvalid{Message: "A port check needs host:port, for example 192.168.1.20:8080."}
		}
	case wire.MonitorPing:
		for _, r := range target {
			ok := r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '.' || r == '_' || r == '-'
			if !ok {
				return &MonitorInvalid{Message: "A ping check takes one machine name or address."}
			}
		}
	default:
		var one int
		if err := s.db.QueryRow(`SELECT 1 FROM apps WHERE id = ?`, target).Scan(&one); err != nil {
			return &MonitorInvalid{Message: "Choose an app that is on this machine."}
		}
	}
	return nil
}

func (s *MonitorService) List() ([]wire.Monitor, error) {
	rows, err := s.db.Query(`SELECT ` + monitorColumns + ` FROM monitors`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []wire.Monitor{}
	for rows.Next() {
		monitor, err := scanMonitor(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, monitorToWire(monitor))
	}
	return out, rows.Err()
}

func (s *MonitorService) Find(id string) (wire.Monitor, error) {
	row, err := s.rowOf(id)
	if err != nil {
		return wire.Monitor{}, err
	}
	return monitorToWire(row), nil
}

func (s *MonitorService) Create(ctx context.Context, input wire.CreateMonitorRequest, meta MonitorMeta) (wire.Monitor, error) {
	if err := s.validateTarget(input.Kind, input.Target); err != nil {
		return wire.Monitor{}, err
	}
	id := ids.NewID()
	createdAt := s.now()
	interval, retries, timeoutMs := 60, 2, 5000
	if input.IntervalS != nil {
		interval = *input.IntervalS
	}
	if input.Retries != nil {
		retries = *input.Retries
	}
	if input.TimeoutMs != nil {
		timeoutMs = *input.TimeoutMs
	}
	if _, err := s.db.Exec(
		`INSERT INTO monitors (id, host_id, name, kind, target, interval_s, retries, timeout_ms,
		 enabled, status, consecutive_failures, consecutive_successes, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'unknown', 0, 0, ?)`,
		id, s.hostID, input.Name, input.Kind, input.Target, interval, retries, timeoutMs, createdAt,
	); err != nil {
		return wire.Monitor{}, err
	}
	hostID := s.hostID
	_ = WriteAudit(s.db, AuditEntry{
		UserID: meta.UserID, HostID: &hostID, Action: "monitor.create", Target: &input.Name,
		Detail: map[string]any{"monitorId": id, "kind": input.Kind, "target": input.Target}, IP: meta.IP,
	})
	return s.Find(id)
}

func (s *MonitorService) Update(ctx context.Context, id string, input wire.UpdateMonitorRequest, meta MonitorMeta) (wire.Monitor, error) {
	row, err := s.rowOf(id)
	if err != nil {
		return wire.Monitor{}, err
	}
	kind := wire.MonitorKind(row.Kind)
	target := row.Target
	if input.Kind != nil {
		kind = *input.Kind
	}
	if input.Target != nil {
		target = *input.Target
	}
	if input.Kind != nil || input.Target != nil {
		if err := s.validateTarget(kind, target); err != nil {
			return wire.Monitor{}, err
		}
	}
	if input.Name != nil {
		_, err = s.db.Exec(`UPDATE monitors SET name = ? WHERE id = ?`, *input.Name, id)
	}
	if err == nil && (input.Kind != nil || input.Target != nil) {
		_, err = s.db.Exec(`UPDATE monitors SET kind = ?, target = ? WHERE id = ?`, kind, target, id)
	}
	if err == nil && input.IntervalS != nil {
		_, err = s.db.Exec(`UPDATE monitors SET interval_s = ? WHERE id = ?`, *input.IntervalS, id)
	}
	if err == nil && input.Retries != nil {
		_, err = s.db.Exec(`UPDATE monitors SET retries = ? WHERE id = ?`, *input.Retries, id)
	}
	if err == nil && input.TimeoutMs != nil {
		_, err = s.db.Exec(`UPDATE monitors SET timeout_ms = ? WHERE id = ?`, *input.TimeoutMs, id)
	}
	if err == nil && input.Enabled != nil {
		enabled := 0
		if *input.Enabled {
			enabled = 1
		}
		_, err = s.db.Exec(`UPDATE monitors SET enabled = ? WHERE id = ?`, enabled, id)
	}
	if err != nil {
		return wire.Monitor{}, err
	}
	name := row.Name
	if input.Name != nil {
		name = *input.Name
	}
	hostID := s.hostID
	_ = WriteAudit(s.db, AuditEntry{
		UserID: meta.UserID, HostID: &hostID, Action: "monitor.update", Target: &name,
		Detail: map[string]any{"monitorId": id}, IP: meta.IP,
	})
	return s.Find(id)
}

func (s *MonitorService) Remove(id string, meta MonitorMeta) error {
	row, err := s.rowOf(id)
	if err != nil {
		return err
	}
	if _, err := s.db.Exec(`DELETE FROM monitors WHERE id = ?`, id); err != nil {
		return err
	}
	hostID := s.hostID
	return WriteAudit(s.db, AuditEntry{
		UserID: meta.UserID, HostID: &hostID, Action: "monitor.remove", Target: &row.Name,
		Detail: map[string]any{"monitorId": id}, IP: meta.IP,
	})
}

func (s *MonitorService) Events(id string, rangeMs int64) ([]wire.MonitorEvent, error) {
	if _, err := s.rowOf(id); err != nil {
		return nil, err
	}
	rows, err := s.db.Query(
		`SELECT id, monitor_id, ts, status, latency_ms, message FROM monitor_events
		 WHERE monitor_id = ? AND ts >= ? ORDER BY ts DESC LIMIT 2000`,
		id, s.now()-rangeMs,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []wire.MonitorEvent{}
	for rows.Next() {
		var (
			event   wire.MonitorEvent
			latency sql.NullInt64
			message sql.NullString
		)
		if err := rows.Scan(&event.ID, &event.MonitorID, &event.TS, &event.Status, &latency, &message); err != nil {
			return nil, err
		}
		event.LatencyMs = i64Ptr(latency)
		event.Message = strPtr(message)
		out = append(out, event)
	}
	return out, rows.Err()
}

func (s *MonitorService) applyResult(ctx context.Context, row *monitorRow, result ProbeResult) error {
	checkedAt := s.now()
	failures, successes := 0, row.ConsecutiveSuccesses+1
	if !result.OK {
		failures = row.ConsecutiveFailures + 1
		successes = 0
	}
	status := wire.MonitorStatus(row.Status)
	if result.OK {
		if status != wire.MonitorUp && successes >= FlapCount {
			status = wire.MonitorUp
		}
	} else if failures >= max(1, row.Retries) {
		status = wire.MonitorDown
	}
	latency := any(nil)
	if result.OK {
		latency = result.LatencyMs
	} else if row.LatencyMs != nil {
		latency = *row.LatencyMs
	}
	lastError := any(nil)
	if !result.OK {
		message := result.Message
		if message == "" {
			message = "The check failed."
		}
		lastError = message
	}
	if _, err := s.db.Exec(
		`UPDATE monitors SET status = ?, consecutive_failures = ?, consecutive_successes = ?,
		 latency_ms = ?, last_checked_at = ?, last_error = ? WHERE id = ?`,
		string(status), failures, successes, latency, checkedAt, lastError, row.ID,
	); err != nil {
		return err
	}
	eventStatus := "down"
	if result.OK {
		eventStatus = "up"
	}
	var message any
	if result.Message != "" {
		message = result.Message
	}
	if _, err := s.db.Exec(
		`INSERT INTO monitor_events (id, monitor_id, ts, status, latency_ms, message) VALUES (?, ?, ?, ?, ?, ?)`,
		ids.NewID(), row.ID, checkedAt, eventStatus, result.LatencyMs, message,
	); err != nil {
		return err
	}

	// Tell someone only when the answer changed, never once per check. "Back
	// up" is for something that was down.
	wasDown := row.Status == string(wire.MonitorDown)
	recovered := status == wire.MonitorUp && wasDown
	if s.notifications == nil {
		return nil
	}
	if status == wire.MonitorDown && !wasDown {
		body := result.Message
		if body == "" {
			body = "the check failed"
		}
		_, _ = s.notifications.Send(ctx, wire.NotificationMessage{
			Level: wire.AlertCritical, Title: row.Name + " is down",
			Body: row.Name + " stopped answering: " + body + ".",
		})
	} else if recovered {
		_, _ = s.notifications.Send(ctx, wire.NotificationMessage{
			Level: wire.AlertInfo, Title: row.Name + " is back up",
			Body: fmt.Sprintf("%s answers again (%d ms).", row.Name, result.LatencyMs),
		})
	}
	return nil
}

// Check runs one monitor now and applies the flap damping.
func (s *MonitorService) Check(ctx context.Context, id string) error {
	s.mu.Lock()
	if s.busy[id] {
		s.mu.Unlock()
		return nil
	}
	s.busy[id] = true
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.busy, id)
		s.mu.Unlock()
	}()
	row, err := s.rowOf(id)
	if err != nil {
		return err
	}
	if !row.Enabled {
		return nil
	}
	result := s.runProbe(ctx, wire.MonitorKind(row.Kind), row.Target, row.TimeoutMs)
	return s.applyResult(ctx, row, result)
}

func (s *MonitorService) Start(ctx context.Context, interval time.Duration) func() {
	if interval == 0 {
		interval = 15 * time.Second
	}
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
				at := s.now()
				rows, err := s.db.Query(`SELECT ` + monitorColumns + ` FROM monitors`)
				if err != nil {
					continue
				}
				var all []*monitorRow
				for rows.Next() {
					if row, err := scanMonitor(rows); err == nil {
						all = append(all, row)
					}
				}
				rows.Close()
				for _, row := range all {
					if !row.Enabled {
						continue
					}
					if row.LastCheckedAt != nil && at-*row.LastCheckedAt < int64(row.IntervalS)*1000 {
						continue
					}
					_ = s.Check(ctx, row.ID)
				}
			}
		}
	}()
	var once sync.Once
	return func() { once.Do(func() { close(stop) }) }
}

var _ = errors.Is
