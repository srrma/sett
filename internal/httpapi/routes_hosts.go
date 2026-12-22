package httpapi

import (
	"database/sql"
	"net/http"
	"strings"

	"github.com/srrma/hearth/internal/core"
	"github.com/srrma/hearth/internal/gametemplates"
	"github.com/srrma/hearth/internal/wire"
)

func (s *Server) requireHost(r *http.Request, id string) (*core.Host, error) {
	host, err := core.GetHost(s.app.DB, id)
	if err != nil {
		return nil, err
	}
	if host == nil {
		return nil, notFound("That machine is not one Hearth knows about.")
	}
	return host, nil
}

func (s *Server) requireHostServices(id string) (*core.HostServices, error) {
	services := s.app.Registry.Get(id)
	if services == nil {
		return nil, apiError(http.StatusNotFound, "HOST_NOT_FOUND", "Hearth does not know that machine.")
	}
	if !services.Connected {
		return nil, apiError(http.StatusServiceUnavailable, "AGENT_OFFLINE", "That machine is not connected right now.")
	}
	return services, nil
}

func (s *Server) requireAppServices(appID string) (*core.HostServices, error) {
	services := s.app.Registry.ForApp(appID)
	if services == nil {
		return nil, apiError(http.StatusNotFound, "APP_NOT_FOUND", "Hearth does not know that app. It may have been removed.")
	}
	if !services.Connected {
		return nil, apiError(http.StatusServiceUnavailable, "AGENT_OFFLINE", "That machine is not connected right now.")
	}
	return services, nil
}

func (s *Server) scheme(r *http.Request) string {
	if forwarded := r.Header.Get("X-Forwarded-Proto"); forwarded != "" {
		return forwarded
	}
	if r.TLS != nil {
		return "https"
	}
	return "http"
}

func (s *Server) listHosts(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleViewer); err != nil {
		return err
	}
	hosts, err := core.ListHosts(s.app.DB)
	if err != nil {
		return err
	}
	out := make([]wire.HostSummary, 0, len(hosts))
	for _, host := range hosts {
		out = append(out, core.ToHostSummary(host, s.app.Metrics.Latest(host.ID)))
	}
	writeJSON(w, http.StatusOK, out)
	return nil
}

func (s *Server) getHost(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleViewer); err != nil {
		return err
	}
	host, err := s.requireHost(r, r.PathValue("id"))
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, core.ToHostDetail(host))
	return nil
}

func (s *Server) createPairing(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleAdmin)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	var body wire.PairingRequest
	if err := decodeBody(r, &body); err != nil {
		return err
	}
	ttl := 0
	if body.TTLSeconds != nil {
		ttl = *body.TTLSeconds
		if ttl < 60 || ttl > 3600 {
			return badRequest("VALIDATION_FAILED", "A pairing token lasts between one minute and one hour.")
		}
	}
	if body.Name != nil && len(strings.TrimSpace(*body.Name)) > 100 {
		return badRequest("VALIDATION_FAILED", "That name is too long.")
	}
	token, expiresAt, name, err := core.CreatePairingToken(s.app.DB, body.Name, ttl, &user.ID, nowMs())
	if err != nil {
		return err
	}
	origin := core.SafeOrigin(s.scheme(r), r.Host, "http://localhost:8080")
	command := core.BuildInstallCommand(origin, token, s.app.HubKey.PublicKeySSH)
	_ = core.WriteAudit(s.app.DB, core.AuditEntry{
		UserID: &user.ID, Action: "host.pairing", Target: name,
		Detail: map[string]any{"expiresAt": expiresAt}, IP: strPointer(s.clientIP(r)),
	})
	writeJSON(w, http.StatusCreated, wire.PairingResponse{Token: token, InstallCommand: command, ExpiresAt: expiresAt})
	return nil
}

func strPointer(value string) *string { return &value }

var labelKeyPattern = func(value string) bool {
	if value == "" || len(value) > 40 {
		return false
	}
	for _, r := range value {
		ok := r >= 'A' && r <= 'Z' || r >= 'a' && r <= 'z' || r >= '0' && r <= '9' ||
			r == '_' || r == '.' || r == '-'
		if !ok {
			return false
		}
	}
	return true
}

func (s *Server) updateHost(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleAdmin)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	var body wire.UpdateHostRequest
	if err := decodeBody(r, &body); err != nil {
		return err
	}
	if body.Name == nil && body.Labels == nil {
		return badRequest("VALIDATION_FAILED", "Send a name, labels, or both.")
	}
	if body.Name != nil {
		trimmed := strings.TrimSpace(*body.Name)
		if trimmed == "" || len(trimmed) > 100 {
			return badRequest("VALIDATION_FAILED", "A machine name is 1 to 100 characters.")
		}
		body.Name = &trimmed
	}
	if body.Labels != nil {
		for key, value := range *body.Labels {
			if !labelKeyPattern(key) || len(value) > 200 {
				return badRequest("VALIDATION_FAILED", "Use letters, numbers, dots, dashes or underscores for label names, and short values.")
			}
		}
	}
	updated, err := core.UpdateHostProfile(s.app.DB, r.PathValue("id"), body.Name, body.Labels)
	if err != nil {
		return err
	}
	if updated == nil {
		return notFound("That machine is not one Hearth knows about.")
	}
	detail := map[string]any{}
	if body.Name != nil {
		detail["name"] = *body.Name
	}
	if body.Labels != nil {
		detail["labels"] = *body.Labels
	}
	_ = core.WriteAudit(s.app.DB, core.AuditEntry{
		UserID: &user.ID, HostID: &updated.ID, Action: "host.update", Target: &updated.Name,
		Detail: detail, IP: strPointer(s.clientIP(r)),
	})
	writeJSON(w, http.StatusOK, core.ToHostDetail(updated))
	return nil
}

func (s *Server) removeHost(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleAdmin)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	host, err := s.requireHost(r, r.PathValue("id"))
	if err != nil {
		return err
	}
	if host.ID == core.LocalHostID {
		return refused("LOCAL_HOST", "The machine Hearth runs on cannot be removed.", "")
	}
	var stackCount int
	if err := s.app.DB.QueryRow(`SELECT COUNT(*) FROM stacks WHERE host_id = ?`, host.ID).Scan(&stackCount); err != nil {
		return err
	}
	force := r.URL.Query().Get("force") == "1"
	if stackCount > 0 && !force {
		return conflict("HOST_HAS_STACKS", "This machine still has stacks. Remove them first, or force removal.")
	}
	if s.agentHub != nil {
		s.agentHub.DisconnectHost(host.ID)
	}
	// One transaction: a machine must not be left half-removed.
	if err := withTxDB(s.app.DB, func(tx *sql.Tx) error {
		for _, statement := range []string{
			`DELETE FROM apps WHERE host_id = ?`,
			`DELETE FROM stacks WHERE host_id = ?`,
			`DELETE FROM metric_samples WHERE host_id = ?`,
			`DELETE FROM hosts WHERE id = ?`,
		} {
			if _, err := tx.Exec(statement, host.ID); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		return err
	}
	_ = core.WriteAudit(s.app.DB, core.AuditEntry{
		UserID: &user.ID, HostID: &host.ID, Action: "host.remove", Target: &host.Name,
		Detail: map[string]any{"hostId": host.ID, "force": force}, IP: strPointer(s.clientIP(r)),
	})
	w.WriteHeader(http.StatusNoContent)
	return nil
}

func (s *Server) hostMetricsNow(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleViewer); err != nil {
		return err
	}
	host, err := s.requireHost(r, r.PathValue("id"))
	if err != nil {
		return err
	}
	// Normally the sampler has a fresh sample; this covers the moment right
	// after boot, when the first tick has not happened yet.
	sample := s.app.Metrics.Latest(host.ID)
	if sample == nil {
		if services := s.app.Registry.Get(host.ID); services != nil && services.Connected {
			if fresh, err := services.Client.StatsOnce(r.Context()); err == nil {
				_ = s.app.Metrics.Record(host.ID, fresh)
				sample = &fresh
			}
		}
	}
	writeJSON(w, http.StatusOK, wire.HostNow{
		HostID: host.ID, Status: wire.HostStatus(host.Status), LastSeenAt: host.LastSeenAt,
		Stale: s.app.Metrics.IsStale(host.ID, nowMs()), Sample: sample,
	})
	return nil
}

func (s *Server) hostMetricsSeries(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleViewer); err != nil {
		return err
	}
	host, err := s.requireHost(r, r.PathValue("id"))
	if err != nil {
		return err
	}
	rangeValue := r.URL.Query().Get("range")
	if rangeValue == "" {
		rangeValue = "1h"
	}
	metricRange := wire.MetricRange(rangeValue)
	if _, ok := core.RangeSteps[metricRange]; !ok {
		return refused("BAD_RANGE", "Ask for a range of 1h, 24h, 7d or 30d.", "")
	}
	series, err := s.app.Metrics.Series(host.ID, metricRange, nowMs())
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, series)
	return nil
}

func (s *Server) listHostApps(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleViewer); err != nil {
		return err
	}
	services, err := s.requireHostServices(r.PathValue("id"))
	if err != nil {
		return err
	}
	if ok, message := services.Client.DockerPing(r.Context()); !ok {
		return &APIError{Status: http.StatusBadGateway, Code: "DOCKER_UNREACHABLE",
			Message: "Docker is not answering on this machine.", Detail: message}
	}
	options := core.AppListOptions{}
	if r.URL.Query().Get("state") == "running" {
		options.State = "running"
	}
	if group := r.URL.Query().Get("group"); group == "stack" || group == "none" {
		options.Group = group
	}
	options.WithStats = r.URL.Query().Get("stats") == "1"
	apps, err := services.Apps.List(options)
	if err != nil {
		return err
	}
	if apps == nil {
		apps = []wire.AppSummary{}
	}
	writeJSON(w, http.StatusOK, apps)
	return nil
}

func (s *Server) listHostStacks(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleViewer); err != nil {
		return err
	}
	services, err := s.requireHostServices(r.PathValue("id"))
	if err != nil {
		return err
	}
	if services.Stacks == nil {
		return apiError(http.StatusNotImplemented, "STACKS_UNSUPPORTED", "Managing stacks on that machine is not available yet.")
	}
	stacks, err := services.Stacks.List(r.Context())
	if err != nil {
		return err
	}
	if stacks == nil {
		stacks = []wire.StackSummary{}
	}
	writeJSON(w, http.StatusOK, stacks)
	return nil
}

func (s *Server) createStack(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleOperator)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	services, err := s.requireHostServices(r.PathValue("id"))
	if err != nil {
		return err
	}
	if services.Stacks == nil {
		return apiError(http.StatusNotImplemented, "STACKS_UNSUPPORTED", "Managing stacks on that machine is not available yet.")
	}
	var body wire.CreateStackRequest
	if err := decodeBody(r, &body); err != nil {
		return err
	}
	if !core.ValidStackName(body.Name) {
		return refused("STACK_INVALID", "Use a stack name with lowercase letters, numbers, dashes or underscores.", "")
	}
	if body.Compose == "" || len(body.Compose) > 512*1024 {
		return badRequest("VALIDATION_FAILED", "The compose file is needed and must be under 512 KiB.")
	}
	if body.Env != nil && len(*body.Env) > 128*1024 {
		return badRequest("VALIDATION_FAILED", "The env file must be under 128 KiB.")
	}
	detail, jobID, err := services.Stacks.Create(r.Context(), core.StackCreateInput{
		Name: body.Name, Compose: body.Compose, Env: body.Env, Start: body.Start,
	}, core.StackMeta{UserID: &user.ID, IP: strPointer(s.clientIP(r))})
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusCreated, wire.CreateStackResponse{Stack: detail, JobID: jobID})
	return nil
}

func (s *Server) listHostGames(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleViewer); err != nil {
		return err
	}
	services, err := s.requireHostServices(r.PathValue("id"))
	if err != nil {
		return err
	}
	if services.Games == nil {
		return apiError(http.StatusNotImplemented, "GAMES_UNSUPPORTED", "Game servers on that machine are not available yet.")
	}
	games, err := services.Games.List(r.Context())
	if err != nil {
		return err
	}
	if games == nil {
		games = []wire.GameSummary{}
	}
	writeJSON(w, http.StatusOK, games)
	return nil
}

func (s *Server) createGame(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleOperator)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	services, err := s.requireHostServices(r.PathValue("id"))
	if err != nil {
		return err
	}
	if services.Games == nil {
		return apiError(http.StatusNotImplemented, "GAMES_UNSUPPORTED", "Game servers on that machine are not available yet.")
	}
	var body wire.CreateGameRequest
	if err := decodeBody(r, &body); err != nil {
		return err
	}
	if body.TemplateID == "" {
		return badRequest("VALIDATION_FAILED", "Choose a game to install.")
	}
	displayName := strings.TrimSpace(body.DisplayName)
	if displayName == "" || len(displayName) > 60 {
		return badRequest("VALIDATION_FAILED", "A server name is 1 to 60 characters.")
	}
	if !body.EULAAccepted {
		return refused("GAME_INVALID", "You must accept the game maker's licence before starting.", "")
	}
	if body.Limits.CPUs <= 0 || body.Limits.MemoryMb <= 0 {
		return badRequest("VALIDATION_FAILED", "Choose how much of the machine the server may use.")
	}
	if body.GamePort != nil && (*body.GamePort < 1 || *body.GamePort > 65535) {
		return badRequest("VALIDATION_FAILED", "Choose a port between 1 and 65535.")
	}
	result, err := services.Games.Create(r.Context(), core.CreateGameInput{
		TemplateID: body.TemplateID, DisplayName: displayName, EULAAccepted: true,
		Answers: gametemplates.Answers(body.Answers), Limits: gametemplates.Limits{
			CPUs: body.Limits.CPUs, MemoryMb: body.Limits.MemoryMb,
		},
		GamePort: body.GamePort,
	}, core.GameMeta{UserID: &user.ID, IP: strPointer(s.clientIP(r))})
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusCreated, result)
	return nil
}
