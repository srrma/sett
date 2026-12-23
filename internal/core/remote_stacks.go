package core

import (
	"context"
	"database/sql"
	"errors"
	"sort"
	"strings"
	"time"

	"github.com/srrma/sett/internal/wire"
)

// RemoteStacks is the stack side of a machine that is not this one: the rows
// are the hub's index (filled from Compose labels by the app sync), the files
// and the Compose process are on that machine, reached through its agent.
type RemoteStacks struct {
	db     DB
	client AgentClient
	hostID string
	jobs   *JobService
	events *EventBus
}

func NewRemoteStacks(db DB, client AgentClient, hostID string, jobs *JobService, events *EventBus) *RemoteStacks {
	return &RemoteStacks{db: db, client: client, hostID: hostID, jobs: jobs, events: events}
}

func (r *RemoteStacks) row(id string) (*stackRow, error) {
	row := r.db.QueryRow(
		`SELECT id, host_id, name, path, compose_file, env_file, source, managed, created_at, updated_at
		 FROM stacks WHERE id = ? AND host_id = ?`, id, r.hostID)
	stack, err := scanStack(row)
	if err == sql.ErrNoRows || stack == nil {
		return nil, &StackNotFound{}
	}
	return stack, err
}

func (r *RemoteStacks) List(ctx context.Context) ([]wire.StackSummary, error) {
	rows, err := r.db.Query(
		`SELECT id, host_id, name, path, compose_file, env_file, source, managed, created_at, updated_at
		 FROM stacks WHERE host_id = ?`, r.hostID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var all []*stackRow
	for rows.Next() {
		stack, err := scanStack(rows)
		if err != nil {
			return nil, err
		}
		all = append(all, stack)
	}
	rows.Close()
	out := make([]wire.StackSummary, 0, len(all))
	for _, stack := range all {
		children, err := stackChildren(r.db, stack.ID)
		if err != nil {
			return nil, err
		}
		out = append(out, summarizeStack(stack, children))
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func (r *RemoteStacks) Detail(ctx context.Context, id string) (wire.StackDetail, error) {
	row, err := r.row(id)
	if err != nil {
		return wire.StackDetail{}, err
	}
	children, err := stackChildren(r.db, row.ID)
	if err != nil {
		return wire.StackDetail{}, err
	}
	detail := wire.StackDetail{StackSummary: summarizeStack(row, children)}
	if compose, ok := r.readText(ctx, row, row.ComposeFile); ok {
		detail.Compose = compose
	}
	if env, ok := r.readText(ctx, row, ".env"); ok {
		masked := MaskEnv(env)
		detail.Env = &masked
	}
	return detail, nil
}

// readText reads one file of a stack through the agent's scoped file access.
func (r *RemoteStacks) readText(ctx context.Context, row *stackRow, name string) (string, bool) {
	if name == "" {
		return "", false
	}
	file, err := r.client.FsRead(ctx, StackScope(row.Name), name)
	if err != nil {
		return "", false
	}
	return file.Content, true
}

var remoteComposeArgs = map[StackAction][]string{
	StackUp:      {"up", "-d"},
	StackDown:    {"down", "--remove-orphans"},
	StackRestart: {"restart"},
	StackPull:    {"pull"},
}

func (r *RemoteStacks) Action(ctx context.Context, id string, action StackAction, meta StackMeta, confirm bool) (wire.Job, error) {
	row, err := r.row(id)
	if err != nil {
		return wire.Job{}, err
	}
	if action == StackDown && !confirm {
		return wire.Job{}, &StackInvalid{Message: "Stopping a stack must be confirmed."}
	}
	composeFile := row.ComposeFile
	if composeFile == "" {
		composeFile = "compose.yaml"
	}
	envFile := ""
	if row.EnvFile != nil {
		envFile = *row.EnvFile
	}
	stackDir := row.Path
	stackName := row.Name
	job := r.jobs.Run("stack."+string(action), func(jobCtx *JobContext) (map[string]any, error) {
		// The job outlives the request that asked for it.
		base := context.Background()
		run := func(args []string, timeout time.Duration) error {
			result, err := r.client.ComposeRun(base, stackName, stackDir, composeFile, envFile, args, timeout)
			if err != nil {
				return err
			}
			if result.Output != "" {
				for _, line := range strings.Split(result.Output, "\n") {
					jobCtx.Line(line)
				}
			}
			if !result.OK {
				message := "The stack could not finish " + actionLabel(string(action)) + ". Open the log for the details."
				if result.TimedOut {
					message = "The stack did not finish " + actionLabel(string(action)) + " because Docker took too long."
				}
				return &StackInvalid{Message: message, Detail: result.Error}
			}
			return nil
		}
		if action == StackUpdate {
			if err := run([]string{"pull"}, composePullTimeout); err != nil {
				return nil, err
			}
			return map[string]any{"stackId": row.ID}, run([]string{"up", "-d"}, composeTimeout)
		}
		if err := run(remoteComposeArgs[action], composeTimeout); err != nil {
			return nil, err
		}
		return map[string]any{"stackId": row.ID}, nil
	})
	return job, nil
}

// ActionNow waits for the same Compose verb.
func (r *RemoteStacks) ActionNow(ctx context.Context, id string, action StackAction, meta StackMeta) error {
	job, err := r.Action(ctx, id, action, meta, true)
	if err != nil {
		return err
	}
	for {
		found := r.jobs.Find(job.ID)
		if found == nil || found.State != wire.JobStateRunning {
			if found != nil && found.State == wire.JobStateFailed {
				return errors.New("The stack action failed.")
			}
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(200 * time.Millisecond):
		}
	}
}

func (r *RemoteStacks) Logs(ctx context.Context, id string, tail int) (wire.StackLogs, error) {
	row, err := r.row(id)
	if err != nil {
		return wire.StackLogs{}, err
	}
	if tail < 1 {
		tail = 500
	}
	children, err := stackChildren(r.db, row.ID)
	if err != nil {
		return wire.StackLogs{}, err
	}
	merged := []wire.StackLogLine{}
	for _, child := range children {
		lines, err := r.client.AppLogs(ctx, child.ID, tail)
		if err != nil {
			continue
		}
		for _, line := range lines {
			merged = append(merged, wire.StackLogLine{Service: serviceName(child), Stream: line.Stream, Text: line.Text})
		}
	}
	if len(merged) > tail {
		merged = merged[len(merged)-tail:]
	}
	return wire.StackLogs{Lines: merged}, nil
}

func (r *RemoteStacks) Remove(ctx context.Context, id string, deleteFiles, eraseFiles bool, meta StackMeta) error {
	row, err := r.row(id)
	if err != nil {
		return err
	}
	if eraseFiles {
		return &StackInvalid{Message: "Erasing a stack folder is only available on the machine Sett runs on."}
	}
	composeFile := row.ComposeFile
	if composeFile == "" {
		composeFile = "compose.yaml"
	}
	if _, ok := r.readText(ctx, row, composeFile); ok {
		envFile := ""
		if row.EnvFile != nil {
			envFile = *row.EnvFile
		}
		result, err := r.client.ComposeRun(ctx, row.Name, row.Path, composeFile, envFile,
			[]string{"down", "--remove-orphans"}, composeTimeout)
		if err != nil {
			return err
		}
		if !result.OK {
			return &StackInvalid{Message: "The stack could not be stopped, so it was not deleted.", Detail: result.Output + result.Error}
		}
	}
	if _, err := r.db.Exec(`DELETE FROM stacks WHERE id = ?`, row.ID); err != nil {
		return err
	}
	if deleteFiles {
		scope := StackScope(row.Name)
		for _, file := range []string{composeFile, ".env"} {
			_ = r.client.FsDelete(ctx, scope, file)
		}
	}
	r.audit("stack.remove", row.Name, meta, map[string]any{"stackId": row.ID, "deleteFiles": deleteFiles, "hostId": r.hostID})
	return nil
}

func (r *RemoteStacks) audit(action, target string, meta StackMeta, detail map[string]any) {
	hostID := r.hostID
	_ = WriteAudit(r.db, AuditEntry{
		UserID: meta.UserID, HostID: &hostID, Action: action, Target: &target, Detail: detail, IP: meta.IP,
	})
}

// stackChildren is the app rows of one stack.
func stackChildren(db DB, stackID string) ([]childApp, error) {
	rows, err := db.Query(
		`SELECT id, name, state, COALESCE(health, 'none'), image, labels_json FROM apps WHERE stack_id = ?`, stackID)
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
