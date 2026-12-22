package httpapi

import (
	"errors"
	"net/http"
	"strings"

	"github.com/srrma/hearth/internal/agent/docker"
	"github.com/srrma/hearth/internal/core"
	"github.com/srrma/hearth/internal/wire"
)

// translateAgent maps a Docker or agent failure to its documented answer.
func translateAgent(err error) error {
	if err == nil {
		return nil
	}
	var apiErr *APIError
	if errors.As(err, &apiErr) {
		return apiErr
	}
	var dockerErr docker.APIError
	if errors.As(err, &dockerErr) {
		// Docker's own words for a taken host port, turned into the same code
		// the stack pre-check uses instead of "Docker is not answering".
		lower := strings.ToLower(dockerErr.Message)
		for _, marker := range []string{"port is already allocated", "address already in use", "ports are not available"} {
			if strings.Contains(lower, marker) {
				return &APIError{
					Status: http.StatusUnprocessableEntity, Code: "PORT_IN_USE",
					Message: "A port this app needs is already used by another program. Stop that program or change the app's port.",
					Detail:  dockerErr.Message,
				}
			}
		}
		switch dockerErr.Status {
		case http.StatusNotFound:
			return apiError(http.StatusNotFound, "APP_NOT_FOUND", "That app is not on this machine any more.")
		case http.StatusConflict:
			return conflict("APP_BUSY", "That app changed a moment ago. Try again.")
		default:
			return &APIError{Status: http.StatusBadGateway, Code: "DOCKER_UNREACHABLE",
				Message: "Docker is not answering on this machine.", Detail: dockerErr.Message}
		}
	}
	if errors.Is(err, docker.ErrDockerTimeout) {
		return &APIError{Status: http.StatusBadGateway, Code: "DOCKER_UNREACHABLE",
			Message: "Docker is not answering on this machine.", Detail: err.Error()}
	}
	return err
}

func (s *Server) getApp(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleViewer); err != nil {
		return err
	}
	services, err := s.requireAppServices(r.PathValue("appId"))
	if err != nil {
		return err
	}
	detail, err := services.Apps.Detail(r.Context(), r.PathValue("appId"))
	if err != nil {
		return translateAgent(err)
	}
	writeJSON(w, http.StatusOK, detail)
	return nil
}

var appActions = map[string]core.AppAction{
	"start": core.AppStart, "stop": core.AppStop, "restart": core.AppRestart,
	"pause": core.AppPause, "unpause": core.AppUnpause,
}

func (s *Server) appAction(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleOperator)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	action, ok := appActions[r.PathValue("action")]
	if !ok {
		return notFound("Hearth has nothing at that address.")
	}
	var body wire.AppActionRequest
	if r.ContentLength != 0 {
		if err := decodeBody(r, &body); err != nil {
			return err
		}
	}
	if body.TimeoutSeconds != nil && (*body.TimeoutSeconds < 1 || *body.TimeoutSeconds > 300) {
		return badRequest("VALIDATION_FAILED", "A timeout is 1 to 300 seconds.")
	}
	services, err := s.requireAppServices(r.PathValue("appId"))
	if err != nil {
		return err
	}
	timeout := 0
	if body.TimeoutSeconds != nil {
		timeout = *body.TimeoutSeconds
	}
	result, err := services.Apps.Act(r.Context(), r.PathValue("appId"), action, core.ActOptions{
		TimeoutSeconds: timeout, UserID: &user.ID, IP: strPointer(s.clientIP(r)),
	})
	if err != nil {
		return translateAgent(err)
	}
	writeJSON(w, http.StatusOK, wire.AppActionResponse{ID: result.ID, State: result.State, Health: result.Health})
	return nil
}

func (s *Server) deleteApp(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleAdmin)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	force := false
	var body struct {
		Force bool `json:"force"`
	}
	if r.ContentLength != 0 {
		if err := decodeBody(r, &body); err != nil {
			return err
		}
		force = body.Force
	}
	services, err := s.requireAppServices(r.PathValue("appId"))
	if err != nil {
		return err
	}
	if _, err := services.Apps.Act(r.Context(), r.PathValue("appId"), core.AppRemove, core.ActOptions{
		Force: force, UserID: &user.ID, IP: strPointer(s.clientIP(r)),
	}); err != nil {
		return translateAgent(err)
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

func (s *Server) appLogs(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleViewer); err != nil {
		return err
	}
	if r.URL.Query().Get("follow") == "1" {
		return badRequest("USE_STREAM", "Live logs use the live connection, not this address.")
	}
	tail := 200
	if requested, ok := atoi(r.URL.Query().Get("tail")); ok {
		tail = min(5000, max(1, requested))
	}
	services, err := s.requireAppServices(r.PathValue("appId"))
	if err != nil {
		return err
	}
	logs, err := services.Apps.Logs(r.Context(), r.PathValue("appId"), tail)
	if err != nil {
		return translateAgent(err)
	}
	writeJSON(w, http.StatusOK, logs)
	return nil
}

func (s *Server) appStats(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleViewer); err != nil {
		return err
	}
	rangeValue := r.URL.Query().Get("range")
	if rangeValue == "" {
		rangeValue = "1h"
	}
	if rangeValue != "1h" {
		return refused("VALIDATION_FAILED", "The app page shows the last hour.", "")
	}
	services, err := s.requireAppServices(r.PathValue("appId"))
	if err != nil {
		return err
	}
	stats, err := services.Apps.Stats(r.Context(), r.PathValue("appId"), wire.MetricRange(rangeValue))
	if err != nil {
		return translateAgent(err)
	}
	writeJSON(w, http.StatusOK, stats)
	return nil
}

// updateApp pulls and recreates the one service an app belongs to.
func (s *Server) updateApp(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleOperator)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	app, err := s.app.Apps.Find(r.PathValue("appId"))
	if err != nil {
		return err
	}
	if app == nil {
		return notFound("That app is not here. It may have been removed.")
	}
	if app.StackID == nil || app.ComposeService == nil {
		return conflict("APP_STANDALONE", "This app was not started from a Compose file, so Hearth cannot update it. Update it with the tool that made it.")
	}
	if err := s.app.Updates.RememberRollback(*app.StackID); err != nil {
		return err
	}
	stacks, err := s.resolveStackService(*app.StackID)
	if err != nil {
		return err
	}
	job, err := stacks.UpdateService(r.Context(), *app.StackID, *app.ComposeService,
		core.StackMeta{UserID: &user.ID, IP: strPointer(s.clientIP(r))})
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusAccepted, map[string]any{"jobId": job.ID})
	return nil
}
