package core

import (
	"encoding/json"
	"strconv"
	"sync"
	"time"

	"github.com/srrma/hearth/internal/ids"
	"github.com/srrma/hearth/internal/wire"
)

func timeNow() time.Time { return time.Now() }

// GetSetting reads one settings row, or "" when it is absent.
func GetSetting(db DB, key string) string {
	var value string
	if err := db.QueryRow(`SELECT value FROM settings WHERE key = ?`, key).Scan(&value); err != nil {
		return ""
	}
	return value
}

func HasSetting(db DB, key string) bool {
	var one int
	return db.QueryRow(`SELECT 1 FROM settings WHERE key = ?`, key).Scan(&one) == nil
}

func SetSetting(db DB, key, value string) error {
	_, err := db.Exec(
		`INSERT INTO settings (key, value) VALUES (?, ?)
		 ON CONFLICT(key) DO UPDATE SET value = excluded.value`, key, value,
	)
	return err
}

func GetSettingNumber(db DB, key string) (float64, bool) {
	stored := GetSetting(db, key)
	if stored == "" {
		return 0, false
	}
	value, err := strconv.ParseFloat(stored, 64)
	if err != nil {
		return 0, false
	}
	return value, true
}

type AuditEntry struct {
	UserID *string
	HostID *string
	Action string
	Target *string
	Detail map[string]any
	IP     *string
}

// WriteAudit: every change made through Hearth leaves one row. Secrets never go
// in Detail: callers pass ids and state, not env or command output.
func WriteAudit(db DB, entry AuditEntry) error {
	var detail *string
	if entry.Detail != nil {
		encoded, err := jsonMarshal(entry.Detail)
		if err != nil {
			return err
		}
		detail = &encoded
	}
	_, err := db.Exec(
		`INSERT INTO audit_log (id, ts, user_id, host_id, action, target, detail, ip)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		ids.NewID(), timeNow().UnixMilli(), entry.UserID, entry.HostID, entry.Action,
		entry.Target, detail, entry.IP,
	)
	return err
}

const (
	keepJobs           = 200
	maxJobLogLines     = 2000
	maxJobLogLineChars = 2000
)

// JobService: long operations (deploy, pull, compose actions) report progress
// through one in-memory workspace. The audit log is the durable record; job
// output is for the person watching it happen.
type JobService struct {
	mu     sync.Mutex
	jobs   map[string]*wire.Job
	order  []string
	events *EventBus
	now    func() int64
}

func NewJobService(events *EventBus) *JobService {
	return &JobService{jobs: map[string]*wire.Job{}, events: events, now: func() int64 { return timeNow().UnixMilli() }}
}

func (s *JobService) snapshot(job *wire.Job) wire.Job {
	copied := *job
	copied.Log = append([]string(nil), job.Log...)
	if job.Result != nil {
		result := make(map[string]any, len(job.Result))
		for key, value := range job.Result {
			result[key] = value
		}
		copied.Result = result
	}
	return copied
}

func (s *JobService) publish(job *wire.Job) {
	if s.events == nil {
		return
	}
	s.events.Publish(wire.JobEvent(0, job.ID, string(job.State), job.Progress))
}

func (s *JobService) Create(kind string) wire.Job {
	s.mu.Lock()
	defer s.mu.Unlock()
	timestamp := s.now()
	job := &wire.Job{
		ID: ids.NewID(), Kind: kind, State: wire.JobStateRunning, Progress: 0,
		Log: []string{}, CreatedAt: timestamp, UpdatedAt: timestamp,
	}
	s.jobs[job.ID] = job
	s.order = append(s.order, job.ID)
	for len(s.order) > keepJobs {
		oldest := s.order[0]
		s.order = s.order[1:]
		delete(s.jobs, oldest)
	}
	s.publish(job)
	return s.snapshot(job)
}

func (s *JobService) Line(id, text string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	job := s.jobs[id]
	if job == nil {
		return
	}
	if len(text) > maxJobLogLineChars {
		text = text[:maxJobLogLineChars]
	}
	job.Log = append(job.Log, text)
	if len(job.Log) > maxJobLogLines {
		job.Log = job.Log[len(job.Log)-maxJobLogLines:]
	}
	job.UpdatedAt = s.now()
}

type JobPatch struct {
	State     *wire.JobState
	Progress  *float64
	Result    map[string]any
	Error     *string
	HasResult bool
}

func (s *JobService) Update(id string, patch JobPatch) *wire.Job {
	s.mu.Lock()
	defer s.mu.Unlock()
	job := s.jobs[id]
	if job == nil {
		return nil
	}
	if patch.State != nil {
		job.State = *patch.State
	}
	if patch.Progress != nil {
		job.Progress = min(1, max(0, *patch.Progress))
	}
	if patch.HasResult {
		job.Result = patch.Result
	}
	if patch.Error != nil {
		job.Error = patch.Error
	}
	job.UpdatedAt = s.now()
	s.publish(job)
	snapshot := s.snapshot(job)
	return &snapshot
}

func (s *JobService) Find(id string) *wire.Job {
	s.mu.Lock()
	defer s.mu.Unlock()
	job := s.jobs[id]
	if job == nil {
		return nil
	}
	snapshot := s.snapshot(job)
	return &snapshot
}

type JobContext struct {
	Line     func(text string)
	Progress func(value float64)
}

// Run starts a job and runs the task in the background; failures land on the
// job instead of a caller that already returned.
func (s *JobService) Run(kind string, task func(ctx *JobContext) (map[string]any, error)) wire.Job {
	job := s.Create(kind)
	context := &JobContext{
		Line: func(text string) { s.Line(job.ID, text) },
		Progress: func(value float64) {
			s.Update(job.ID, JobPatch{Progress: &value})
		},
	}
	go func() {
		result, err := task(context)
		if err != nil {
			message := err.Error()
			if message == "" {
				message = "The operation did not finish. Check the log for details."
			}
			s.Line(job.ID, message)
			state, progress := wire.JobStateFailed, 0.0
			_ = progress
			s.Update(job.ID, JobPatch{State: &state, Error: &message})
			return
		}
		state, progress := wire.JobStateDone, 1.0
		s.Update(job.ID, JobPatch{State: &state, Progress: &progress, Result: result, HasResult: true})
	}()
	return job
}

func jsonMarshal(value any) (string, error) {
	encoded, err := json.Marshal(value)
	return string(encoded), err
}
