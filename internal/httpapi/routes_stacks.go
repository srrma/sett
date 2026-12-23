package httpapi

import (
	"context"
	"net/http"

	"github.com/srrma/sett/internal/core"
	"github.com/srrma/sett/internal/wire"
)

// stackOps is what the stack routes need; the local service and the remote
// manager both satisfy it.
type stackOps interface {
	List(context.Context) ([]wire.StackSummary, error)
	Detail(context.Context, string) (wire.StackDetail, error)
	Action(context.Context, string, core.StackAction, core.StackMeta, bool) (wire.Job, error)
	Logs(context.Context, string, int) (wire.StackLogs, error)
	Remove(context.Context, string, bool, bool, core.StackMeta) error
}

func (s *Server) hostStackOps(hostID string) (stackOps, error) {
	services := s.app.Registry.Get(hostID)
	if services == nil {
		return nil, apiError(http.StatusNotFound, "HOST_NOT_FOUND", "Sett does not know that machine.")
	}
	if services.Stacks != nil {
		return services.Stacks, nil
	}
	if services.RemoteStacks != nil {
		return services.RemoteStacks, nil
	}
	return nil, apiError(http.StatusNotImplemented, "STACKS_UNSUPPORTED", "Managing stacks on that machine is not available yet.")
}

func (s *Server) resolveStackOps(id string) (stackOps, error) {
	var hostID string
	if err := s.app.DB.QueryRow(`SELECT host_id FROM stacks WHERE id = ?`, id).Scan(&hostID); err != nil {
		return nil, &core.StackNotFound{}
	}
	return s.hostStackOps(hostID)
}

func (s *Server) resolveStackService(id string) (*core.StackService, error) {
	var hostID string
	if err := s.app.DB.QueryRow(`SELECT host_id FROM stacks WHERE id = ?`, id).Scan(&hostID); err != nil {
		return nil, &core.StackNotFound{}
	}
	host, err := core.GetHost(s.app.DB, hostID)
	if err != nil {
		return nil, err
	}
	if host == nil {
		return nil, &core.StackNotFound{}
	}
	services := s.app.Registry.Get(hostID)
	if services == nil || !services.Connected {
		return nil, apiError(http.StatusServiceUnavailable, "AGENT_OFFLINE", "That machine is not connected right now.")
	}
	if services.Stacks == nil {
		return nil, apiError(http.StatusNotImplemented, "STACKS_UNSUPPORTED", "Managing stacks on that machine is not available yet.")
	}
	return services.Stacks, nil
}

func (s *Server) getStack(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleViewer); err != nil {
		return err
	}
	stacks, err := s.resolveStackOps(r.PathValue("id"))
	if err != nil {
		return err
	}
	detail, err := stacks.Detail(r.Context(), r.PathValue("id"))
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, detail)
	return nil
}

func (s *Server) updateStack(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleOperator)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	var body wire.UpdateStackRequest
	if err := decodeBody(r, &body); err != nil {
		return err
	}
	if body.Compose == nil && body.Env == nil {
		return badRequest("VALIDATION_FAILED", "Send a compose file, an env file, or both.")
	}
	if body.Compose != nil && (*body.Compose == "" || len(*body.Compose) > 512*1024) {
		return badRequest("VALIDATION_FAILED", "The compose file is needed and must be under 512 KiB.")
	}
	if body.Env != nil && len(*body.Env) > 128*1024 {
		return badRequest("VALIDATION_FAILED", "The env file must be under 128 KiB.")
	}
	stacks, err := s.resolveStackService(r.PathValue("id"))
	if err != nil {
		return err
	}
	detail, err := stacks.Update(r.Context(), r.PathValue("id"), body.Compose, body.Env,
		core.StackMeta{UserID: &user.ID, IP: strPointer(s.clientIP(r))})
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, detail)
	return nil
}

func (s *Server) adoptStack(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleAdmin)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	stacks, err := s.resolveStackService(r.PathValue("id"))
	if err != nil {
		return err
	}
	detail, err := stacks.Adopt(r.Context(), r.PathValue("id"),
		core.StackMeta{UserID: &user.ID, IP: strPointer(s.clientIP(r))})
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, detail)
	return nil
}

var stackActions = map[string]core.StackAction{
	"up": core.StackUp, "down": core.StackDown, "restart": core.StackRestart,
	"pull": core.StackPull, "update": core.StackUpdate,
}

func (s *Server) stackAction(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleOperator)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	action, ok := stackActions[r.PathValue("action")]
	if !ok {
		return notFound("Sett has nothing at that address.")
	}
	confirm := false
	if action == core.StackDown {
		var body wire.StackConfirmRequest
		if r.ContentLength != 0 {
			if err := decodeBody(r, &body); err != nil {
				return err
			}
		}
		confirm = body.Confirm
	}
	stacks, err := s.resolveStackOps(r.PathValue("id"))
	if err != nil {
		return err
	}
	// Updating can recreate every container, so what they ran before is kept
	// for a day, for the "go back" button.
	if action == core.StackUpdate && s.app.Updates != nil {
		_ = s.app.Updates.RememberRollback(r.PathValue("id"))
	}
	job, err := stacks.Action(r.Context(), r.PathValue("id"), action,
		core.StackMeta{UserID: &user.ID, IP: strPointer(s.clientIP(r))}, confirm)
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusAccepted, wire.StackActionResponse{JobID: job.ID})
	return nil
}

func (s *Server) stackLogs(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleViewer); err != nil {
		return err
	}
	tail := 500
	if requested, ok := atoi(r.URL.Query().Get("tail")); ok {
		tail = min(5000, max(1, requested))
	}
	stacks, err := s.resolveStackOps(r.PathValue("id"))
	if err != nil {
		return err
	}
	logs, err := stacks.Logs(r.Context(), r.PathValue("id"), tail)
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, logs)
	return nil
}

func (s *Server) deleteStack(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleAdmin)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	var body wire.StackDeleteRequest
	if err := decodeBody(r, &body); err != nil {
		return err
	}
	if !body.Confirm {
		return badRequest("VALIDATION_FAILED", "Deleting a stack must be confirmed.")
	}
	// A game's stack is removed from the game's page, which makes the person
	// type the server's name first; the stack list must not skip that step.
	var gameName string
	if err := s.app.DB.QueryRow(`SELECT display_name FROM games WHERE stack_id = ?`, r.PathValue("id")).Scan(&gameName); err == nil {
		return conflict("STACK_HAS_GAME", "This stack runs the server \""+gameName+"\". Delete it from the server's own page instead.")
	}
	stacks, err := s.resolveStackOps(r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := stacks.Remove(r.Context(), r.PathValue("id"), body.DeleteFiles, body.EraseFiles,
		core.StackMeta{UserID: &user.ID, IP: strPointer(s.clientIP(r))}); err != nil {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

func (s *Server) stackUpdates(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleViewer); err != nil {
		return err
	}
	all, err := s.app.Updates.Checks()
	if err != nil {
		return err
	}
	images := []wire.ImageCheck{}
	for _, check := range all {
		if check.StackID == r.PathValue("id") {
			images = append(images, check)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"images": images})
	return nil
}

func (s *Server) checkStackUpdates(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleOperator); err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	images, err := s.app.Updates.CheckStack(r.Context(), r.PathValue("id"))
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, map[string]any{"images": images})
	return nil
}

func (s *Server) stackRollbacks(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleAdmin); err != nil {
		return err
	}
	rollbacks, err := s.app.Updates.Rollbacks(r.PathValue("id"))
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, rollbacks)
	return nil
}

func (s *Server) rollbackStack(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleAdmin)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	stackID := r.PathValue("id")
	candidates, err := s.app.Updates.Rollbacks(stackID)
	if err != nil {
		return err
	}
	if len(candidates) == 0 {
		return refused("NOTHING_TO_ROLL_BACK", "There is no earlier version to go back to, or the 24 hours are over.", "")
	}
	for _, candidate := range candidates {
		if err := s.app.Agent.TagImage(r.Context(), candidate.PreviousImageID, candidate.Image); err != nil {
			return err
		}
	}
	stacks, err := s.resolveStackService(stackID)
	if err != nil {
		return err
	}
	job, err := stacks.Action(r.Context(), stackID, core.StackUp,
		core.StackMeta{UserID: &user.ID, IP: strPointer(s.clientIP(r))}, false)
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusAccepted, map[string]any{"jobId": job.ID, "rolledBack": len(candidates)})
	return nil
}
