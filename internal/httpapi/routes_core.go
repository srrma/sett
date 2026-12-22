package httpapi

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"golang.org/x/sys/unix"

	"github.com/srrma/hearth/internal/core"
	"github.com/srrma/hearth/internal/ids"
	"github.com/srrma/hearth/internal/security"
	"github.com/srrma/hearth/internal/wire"
)

type userRow struct {
	ID           string
	Email        string
	Name         string
	PasswordHash string
	Role         wire.Role
	Disabled     bool
}

func (s *Server) userCount() (int, error) {
	var count int
	err := s.app.DB.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&count)
	return count, err
}

func (s *Server) userByEmail(email string) (*userRow, error) {
	var (
		user     userRow
		disabled int
	)
	err := s.app.DB.QueryRow(
		`SELECT id, email, name, password_hash, role, disabled FROM users WHERE email = ?`, email,
	).Scan(&user.ID, &user.Email, &user.Name, &user.PasswordHash, &user.Role, &disabled)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	user.Disabled = disabled == 1
	return &user, nil
}

func (s *Server) userByID(id string) (*userRow, error) {
	var (
		user     userRow
		disabled int
	)
	err := s.app.DB.QueryRow(
		`SELECT id, email, name, password_hash, role, disabled FROM users WHERE id = ?`, id,
	).Scan(&user.ID, &user.Email, &user.Name, &user.PasswordHash, &user.Role, &disabled)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	user.Disabled = disabled == 1
	return &user, nil
}

func (s *Server) health(w http.ResponseWriter, r *http.Request) error {
	dbState := "ok"
	if err := s.app.DB.QueryRow(`SELECT 1`).Scan(new(int)); err != nil {
		dbState = "error"
	}
	dockerState := "error"
	pingCtx, cancel := contextWithTimeout(r, 1500)
	defer cancel()
	if ok, _ := s.app.Agent.DockerPing(pingCtx); ok {
		dockerState = "ok"
	}
	agentsState := "degraded"
	if s.app.Metrics.Latest(core.LocalHostID) != nil {
		agentsState = "ok"
	}
	status := "degraded"
	if dbState == "ok" && agentsState == "ok" {
		status = "ok"
	}
	writeJSON(w, http.StatusOK, wire.Health{
		Status: status, Version: s.app.Version,
		Checks: wire.HealthChecks{DB: dbState, Docker: dockerState, Agents: agentsState},
	})
	return nil
}

func (s *Server) version(w http.ResponseWriter, r *http.Request) error {
	writeJSON(w, http.StatusOK, wire.VersionResponse{
		Core: s.app.Version, AgentProtocol: wire.AgentProtocol, Web: s.app.Version,
	})
	return nil
}

func (s *Server) setupStatus(w http.ResponseWriter, r *http.Request) error {
	count, err := s.userCount()
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, wire.SetupStatus{NeedsAdmin: count == 0, Version: s.app.Version})
	return nil
}

type setupCheck struct {
	ID     string `json:"id"`
	Label  string `json:"label"`
	OK     bool   `json:"ok"`
	Detail string `json:"detail"`
	Fix    string `json:"fix,omitempty"`
}

// setupChecks is the "check the machine" step: answers a person can act on,
// before they have an account. Nothing here is fatal: a warning has a fix line.
func (s *Server) setupChecks(w http.ResponseWriter, r *http.Request) error {
	checks := []setupCheck{}

	dockerOK, dockerMessage := s.app.Agent.DockerPing(r.Context())
	check := setupCheck{ID: "docker", Label: "Docker is running", OK: dockerOK,
		Detail: dockerMessage}
	if dockerOK {
		check.Detail = "Docker answered."
	} else if check.Detail == "" {
		check.Detail = "Docker did not answer."
	} else {
		check.Fix = "Start Docker: sudo systemctl start docker"
	}
	checks = append(checks, check)

	compose := ""
	if info, err := s.app.Agent.HostInfo(r.Context()); err == nil {
		compose = strings.TrimSpace(info.ComposeVersion)
	}
	check = setupCheck{ID: "compose", Label: "Docker Compose is installed", OK: compose != "",
		Detail: compose}
	if compose == "" {
		check.Detail = "Not found."
		check.Fix = "Install the Compose plugin: sudo apt-get install docker-compose-plugin"
	}
	checks = append(checks, check)

	writable := false
	if err := os.MkdirAll(s.app.Config.StacksDir, 0o755); err == nil {
		if probe, err := os.CreateTemp(s.app.Config.StacksDir, ".hearth-write-"); err == nil {
			writable = true
			probe.Close()
			_ = os.Remove(probe.Name())
		}
	}
	check = setupCheck{ID: "stacks", Label: "The stacks folder can be written", OK: writable,
		Detail: s.app.Config.StacksDir}
	if !writable {
		check.Fix = "Create it and give it to Hearth: sudo install -d -o hearth -g hearth " + s.app.Config.StacksDir
	}
	checks = append(checks, check)

	var stat unix.Statfs_t
	free := uint64(0)
	if err := unix.Statfs(s.app.Config.DataDir, &stat); err == nil {
		free = stat.Bavail * uint64(stat.Bsize)
	}
	twoGb := uint64(2 * 1024 * 1024 * 1024)
	check = setupCheck{ID: "disk", Label: "Enough disk space", OK: free >= twoGb,
		Detail: fmtGb(free) + " GB free."}
	if free < twoGb {
		check.Fix = "Free at least 2 GB on the disk Hearth uses."
	}
	checks = append(checks, check)

	checks = append(checks, setupCheck{ID: "port", Label: "Hearth is answering", OK: true,
		Detail: "On " + s.app.Config.Listen + "."})

	writeJSON(w, http.StatusOK, map[string]any{"checks": checks})
	return nil
}

func fmtGb(bytes uint64) string {
	tenths := bytes * 10 / (1024 * 1024 * 1024)
	return itoa(int(tenths/10)) + "." + itoa(int(tenths%10))
}

func (s *Server) setupAdmin(w http.ResponseWriter, r *http.Request) error {
	count, err := s.userCount()
	if err != nil {
		return err
	}
	if count > 0 {
		return conflict("SETUP_ALREADY_DONE", "This machine already has an account. Sign in instead.")
	}
	var raw struct {
		Email    string `json:"email"`
		Name     string `json:"name"`
		Password string `json:"password"`
	}
	if err := decodeBody(r, &raw); err != nil {
		return err
	}
	// The sentence that says what to change comes from the password rule, not
	// from a schema.
	if err := security.AssertPasswordAcceptable(raw.Password); err != nil {
		return err
	}
	email := strings.ToLower(strings.TrimSpace(raw.Email))
	name := strings.TrimSpace(raw.Name)
	if !emailPattern.MatchString(email) || len(email) > 200 {
		return badRequest("VALIDATION_FAILED", "Enter an email address.")
	}
	if name == "" || len(name) > 100 {
		return badRequest("VALIDATION_FAILED", "Your name is needed.")
	}
	hash, err := security.HashPassword(raw.Password)
	if err != nil {
		return err
	}
	now := nowMs()
	user := userRow{ID: ids.NewID(), Email: email, Name: name, PasswordHash: hash, Role: wire.RoleAdmin}
	err = withTxDB(s.app.DB, func(tx *sql.Tx) error {
		// The check and the insert run in one transaction: two first-run
		// requests arriving together must not both become an admin.
		var existing int
		if err := tx.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&existing); err != nil {
			return err
		}
		if existing > 0 {
			return conflict("SETUP_ALREADY_DONE", "This machine already has an account. Sign in instead.")
		}
		_, err := tx.Exec(
			`INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
			user.ID, user.Email, user.Name, user.PasswordHash, user.Role, now,
		)
		return err
	})
	if err != nil {
		return err
	}
	session, err := security.CreateSession(s.app.DB, user.ID, s.clientIP(r), r.UserAgent(), now)
	if err != nil {
		return err
	}
	s.setAuthCookies(w, s.isSecureRequest(r), session)
	writeJSON(w, http.StatusCreated, wire.AuthResult{User: wire.User{
		ID: user.ID, Email: user.Email, Name: user.Name, Role: user.Role,
	}})
	return nil
}

var emailPattern = regexp.MustCompile(`^[^\s@]+@[^\s@]+$`)

var placeholderOnce sync.Once
var placeholderHash string

// placeholder is verified against even when the address is unknown, so timing
// gives nothing away.
func placeholder() string {
	placeholderOnce.Do(func() {
		placeholderHash, _ = security.HashPassword("hearth-placeholder-not-a-real-account")
	})
	return placeholderHash
}

func (s *Server) login(w http.ResponseWriter, r *http.Request) error {
	ip := s.clientIP(r)
	key := "login:" + ip
	decision := s.app.Limiter.Check(key)
	if !decision.Allowed {
		w.Header().Set("Retry-After", itoa(decision.RetryAfterSeconds))
		return apiError(http.StatusTooManyRequests, "RATE_LIMITED", "Too many sign-in attempts. Wait a minute and try again.")
	}
	var body wire.LoginRequest
	if err := decodeBody(r, &body); err != nil {
		return err
	}
	email := strings.ToLower(strings.TrimSpace(body.Email))
	found, err := s.userByEmail(email)
	if err != nil {
		return err
	}
	stored := placeholder()
	if found != nil {
		stored = found.PasswordHash
	}
	matches := security.VerifyPassword(stored, body.Password)
	if found == nil || !matches || found.Disabled {
		s.app.Limiter.RecordFailure(key)
		return apiError(http.StatusUnauthorized, "UNAUTHENTICATED", "That email address and password do not match.")
	}
	s.app.Limiter.Reset(key)
	now := nowMs()
	if _, err := s.app.DB.Exec(`UPDATE users SET last_login_at = ? WHERE id = ?`, now, found.ID); err != nil {
		return err
	}
	session, err := security.CreateSession(s.app.DB, found.ID, ip, r.UserAgent(), now)
	if err != nil {
		return err
	}
	s.setAuthCookies(w, s.isSecureRequest(r), session)
	writeJSON(w, http.StatusOK, wire.AuthResult{User: wire.User{ID: found.ID, Email: found.Email, Name: found.Name, Role: found.Role}})
	return nil
}

func (s *Server) changePassword(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, "")
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	var body wire.ChangePasswordRequest
	if err := decodeBody(r, &body); err != nil {
		return err
	}
	row, err := s.userByID(user.ID)
	if err != nil {
		return err
	}
	if row == nil {
		return unauthenticated()
	}
	if !security.VerifyPassword(row.PasswordHash, body.CurrentPassword) {
		return refused("WRONG_PASSWORD", "The current password is not right.", "")
	}
	if err := security.AssertPasswordAcceptable(body.NewPassword); err != nil {
		return err
	}
	hash, err := security.HashPassword(body.NewPassword)
	if err != nil {
		return err
	}
	if _, err := s.app.DB.Exec(`UPDATE users SET password_hash = ? WHERE id = ?`, hash, user.ID); err != nil {
		return err
	}
	// Every other session is signed out; this one keeps working.
	token := ""
	if cookie, err := r.Cookie(security.SessionCookie); err == nil {
		token = cookie.Value
	}
	if _, err := s.app.DB.Exec(
		`DELETE FROM sessions WHERE user_id = ? AND token_hash != ?`, user.ID, security.HashToken(token),
	); err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	return nil
}

func (s *Server) logout(w http.ResponseWriter, r *http.Request) error {
	token := ""
	if cookie, err := r.Cookie(security.SessionCookie); err == nil {
		token = cookie.Value
	}
	if token != "" {
		if s.currentUser(r) != nil {
			if err := requireCSRF(r); err != nil {
				return err
			}
		}
		if err := security.DestroySession(s.app.DB, token); err != nil {
			return err
		}
	}
	s.clearAuthCookies(w)
	w.WriteHeader(http.StatusNoContent)
	return nil
}

func (s *Server) me(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, "")
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, wire.AuthMe{
		User: toPublicUser(user),
		Permissions: wire.Permissions{
			CanOperate: roleAtLeast(user.Role, wire.RoleOperator),
			CanAdmin:   roleAtLeast(user.Role, wire.RoleAdmin),
		},
	})
	return nil
}

func (s *Server) installAgentScript(w http.ResponseWriter, r *http.Request) error {
	path := s.app.InstallerPath
	if path == "" {
		return apiError(http.StatusNotFound, "NOT_FOUND", "The agent installer is not included in this build.")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return apiError(http.StatusNotFound, "NOT_FOUND", "The agent installer is not included in this build.")
	}
	w.Header().Set("Content-Type", "text/x-shellscript; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(data)
	return nil
}

func (s *Server) getJob(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleViewer); err != nil {
		return err
	}
	job := s.app.Jobs.Find(r.PathValue("id"))
	if job == nil {
		return apiError(http.StatusNotFound, "JOB_NOT_FOUND",
			"That job is not here. It may have finished before Hearth restarted.")
	}
	writeJSON(w, http.StatusOK, job)
	return nil
}

func (s *Server) eventsSocket(w http.ResponseWriter, r *http.Request) error {
	if !sameOrigin(r) {
		return forbidden("This page may not open that connection.")
	}
	if _, err := s.requireUser(r, wire.RoleViewer); err != nil {
		if apiErr := failureFor(err); apiErr.Status == http.StatusUnauthorized {
			return apiError(http.StatusUnauthorized, "UNAUTHENTICATED", "Sign in to see live updates.")
		}
		return err
	}
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return nil
	}
	ctx := r.Context()
	events, unsubscribe := s.app.Events.Subscribe(nil)
	defer unsubscribe()
	defer conn.CloseNow()

	write := func(event wire.WSEvent) error {
		encoded, err := json.Marshal(event)
		if err != nil {
			return err
		}
		writeCtx, cancel := contextWithTimeoutRaw(ctx, 5)
		defer cancel()
		return conn.Write(writeCtx, websocket.MessageText, encoded)
	}
	if err := write(s.app.Events.Hello()); err != nil {
		return nil
	}

	// Read frames in the background: a subscribe narrows the stream.
	go func() {
		for {
			_, data, err := conn.Read(ctx)
			if err != nil {
				return
			}
			var frame wire.WSClientFrame
			if json.Unmarshal(data, &frame) != nil || frame.Type != "subscribe" {
				continue
			}
			unsubscribe()
			events, unsubscribe = s.app.Events.Subscribe(frame.Topics)
		}
	}()

	for {
		select {
		case <-ctx.Done():
			return nil
		case event := <-events:
			if err := write(event); err != nil {
				return nil
			}
		}
	}
}

// sameOrigin refuses a socket opened by a page from another site.
func sameOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	}
	parsed, err := url.Parse(origin)
	if err != nil {
		return false
	}
	return parsed.Host == r.Host
}

func decodeBody(r *http.Request, target any) error {
	limited := http.MaxBytesReader(nil, r.Body, maxBodyBytes)
	decoder := json.NewDecoder(limited)
	if err := decoder.Decode(target); err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			return apiError(http.StatusRequestEntityTooLarge, "TOO_LARGE",
				"That was too much for Hearth to take in one request. Send a smaller file.")
		}
		return badRequest("VALIDATION_FAILED", "Some of the details Hearth received were not usable.")
	}
	return nil
}

func withTxDB(db *sql.DB, run func(tx *sql.Tx) error) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	if err := run(tx); err != nil {
		_ = tx.Rollback()
		return err
	}
	return tx.Commit()
}

func contextWithTimeout(r *http.Request, milliseconds int) (context.Context, context.CancelFunc) {
	return context.WithTimeout(r.Context(), time.Duration(milliseconds)*time.Millisecond)
}

func contextWithTimeoutRaw(ctx context.Context, seconds int) (context.Context, context.CancelFunc) {
	return context.WithTimeout(ctx, time.Duration(seconds)*time.Second)
}
