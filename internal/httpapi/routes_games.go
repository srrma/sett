package httpapi

import (
	"errors"
	"io"
	"net/http"

	"github.com/srrma/sett/internal/agent/fsguard"
	"github.com/srrma/sett/internal/agent/rpc"
	"github.com/srrma/sett/internal/core"
	"github.com/srrma/sett/internal/gametemplates"
	"github.com/srrma/sett/internal/wire"
)

func (s *Server) localGames() (*core.GameService, error) {
	services := s.app.Registry.Get(core.LocalHostID)
	if services == nil || services.Games == nil {
		return nil, apiError(http.StatusServiceUnavailable, "GAMES_UNAVAILABLE", "Game servers are not available on this machine.")
	}
	return services.Games, nil
}

// agentFailure maps a refusal from the agent, which travels as a JSON-RPC
// code, to a sentence a person can act on - never an internal error with a
// host path.
func agentFailure(err error) error {
	if err == nil {
		return nil
	}
	var failure *rpc.Failure
	if errors.As(err, &failure) {
		switch failure.Code {
		case rpc.Forbidden:
			return badRequest("FORBIDDEN_PATH", "That path is outside the game's data folder.")
		case rpc.NotFound:
			return apiError(http.StatusNotFound, "NOT_FOUND", failure.Message)
		case rpc.Conflict:
			return conflict("CONFLICT", failure.Message)
		case rpc.InsufficientDisk:
			return refused("INSUFFICIENT_DISK", failure.Message, "")
		case rpc.InvalidParams:
			return badRequest("VALIDATION_FAILED", failure.Message)
		default:
			return refused("FILE_OPERATION_FAILED", failure.Message, "")
		}
	}
	var forbidden *fsguard.ForbiddenPathError
	if errors.As(err, &forbidden) {
		return badRequest("FORBIDDEN_PATH", "That path is outside the game's data folder.")
	}
	return err
}

// fileScope names the game's data folder as the scope; a request never names
// a path.
func (s *Server) fileScope(gameID string) (core.ScopeParam, *core.GameService, error) {
	games, err := s.localGames()
	if err != nil {
		return core.ScopeParam{}, nil, err
	}
	stack := games.StackForGame(gameID)
	if stack == nil {
		return core.ScopeParam{}, nil, &core.GameNotFound{}
	}
	return core.ScopeParam{Kind: "game", GameID: gameID, StackName: stack.Name}, games, nil
}

func (s *Server) allowFileWrite(gameID string) error {
	decision := s.fileWrites.Hit(gameID)
	if !decision.Allowed {
		return &core.GameRateLimited{RetryAfterSeconds: decision.RetryAfterSeconds}
	}
	return nil
}

func (s *Server) gameTemplates(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleViewer); err != nil {
		return err
	}
	games, err := s.localGames()
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, games.Templates())
	return nil
}

func (s *Server) getGame(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleViewer); err != nil {
		return err
	}
	games, err := s.localGames()
	if err != nil {
		return err
	}
	detail, err := games.Detail(r.Context(), r.PathValue("id"))
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, detail)
	return nil
}

func (s *Server) gameAction(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleOperator)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	action := r.PathValue("action")
	if action != "start" && action != "stop" && action != "restart" {
		return notFound("Sett has nothing at that address.")
	}
	games, err := s.localGames()
	if err != nil {
		return err
	}
	result, err := games.Action(r.Context(), r.PathValue("id"), action,
		core.GameMeta{UserID: &user.ID, IP: strPointer(s.clientIP(r))})
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, result)
	return nil
}

func (s *Server) gameLimits(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleOperator)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	var body wire.UpdateGameLimitsRequest
	if err := decodeBody(r, &body); err != nil {
		return err
	}
	if body.Limits.CPUs <= 0 || body.Limits.MemoryMb <= 0 {
		return badRequest("VALIDATION_FAILED", "Choose how much of the machine the server may use.")
	}
	games, err := s.localGames()
	if err != nil {
		return err
	}
	confirm := body.ConfirmRunning != nil && *body.ConfirmRunning
	result, err := games.SetLimits(r.Context(), r.PathValue("id"),
		gametemplates.Limits{CPUs: body.Limits.CPUs, MemoryMb: body.Limits.MemoryMb}, confirm,
		core.GameMeta{UserID: &user.ID, IP: strPointer(s.clientIP(r))})
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, result)
	return nil
}

func (s *Server) gameCommand(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleOperator)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	var body wire.GameCommandRequest
	if err := decodeBody(r, &body); err != nil {
		return err
	}
	if body.Command == "" || len(body.Command) > 1000 {
		return badRequest("VALIDATION_FAILED", "A command is 1 to 1000 characters.")
	}
	games, err := s.localGames()
	if err != nil {
		return err
	}
	output, err := games.Command(r.Context(), r.PathValue("id"), body.Command,
		core.GameMeta{UserID: &user.ID, IP: strPointer(s.clientIP(r))})
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, output)
	return nil
}

func (s *Server) gameBackups(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleViewer); err != nil {
		return err
	}
	games, err := s.localGames()
	if err != nil {
		return err
	}
	detail, err := games.Detail(r.Context(), r.PathValue("id"))
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, detail.Backups)
	return nil
}

func (s *Server) createGameBackup(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleOperator)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	games, err := s.localGames()
	if err != nil {
		return err
	}
	backup, err := games.CreateBackup(r.Context(), r.PathValue("id"), "manual",
		core.GameMeta{UserID: &user.ID, IP: strPointer(s.clientIP(r))})
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, wire.CreateBackupResponse{Backup: backup})
	return nil
}

func (s *Server) restoreGameBackup(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleAdmin)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	var body wire.RestoreBackupRequest
	if err := decodeBody(r, &body); err != nil {
		return err
	}
	if !body.Confirm {
		return badRequest("VALIDATION_FAILED", "Restoring a backup must be confirmed.")
	}
	games, err := s.localGames()
	if err != nil {
		return err
	}
	result, err := games.RestoreBackup(r.Context(), r.PathValue("id"), r.PathValue("backupId"),
		core.GameMeta{UserID: &user.ID, IP: strPointer(s.clientIP(r))})
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, result)
	return nil
}

func (s *Server) deleteGameBackup(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleAdmin)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	games, err := s.localGames()
	if err != nil {
		return err
	}
	if err := games.DeleteBackup(r.Context(), r.PathValue("id"), r.PathValue("backupId"),
		core.GameMeta{UserID: &user.ID, IP: strPointer(s.clientIP(r))}); err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	return nil
}

func (s *Server) gameBackupSettings(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleOperator)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	var body wire.BackupSettingsRequest
	if err := decodeBody(r, &body); err != nil {
		return err
	}
	if body.BackupKeep != nil && (*body.BackupKeep < 1 || *body.BackupKeep > 20) {
		return badRequest("VALIDATION_FAILED", "Keep 1 to 20 backups.")
	}
	if body.BackupHour != nil && (*body.BackupHour < 0 || *body.BackupHour > 23) {
		return badRequest("VALIDATION_FAILED", "The backup hour is 0 to 23.")
	}
	games, err := s.localGames()
	if err != nil {
		return err
	}
	detail, err := games.SetBackupSettings(r.Context(), r.PathValue("id"), body,
		core.GameMeta{UserID: &user.ID, IP: strPointer(s.clientIP(r))})
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, detail)
	return nil
}

func (s *Server) gamePlayers(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleViewer); err != nil {
		return err
	}
	games, err := s.localGames()
	if err != nil {
		return err
	}
	players, err := games.Players(r.Context(), r.PathValue("id"))
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, players)
	return nil
}

func (s *Server) deleteGame(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleAdmin)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	var body wire.DeleteGameRequest
	if err := decodeBody(r, &body); err != nil {
		return err
	}
	games, err := s.localGames()
	if err != nil {
		return err
	}
	if err := games.Remove(r.Context(), r.PathValue("id"), body,
		core.GameMeta{UserID: &user.ID, IP: strPointer(s.clientIP(r))}); err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	return nil
}

// ---- files: every path is relative to the game's data folder ----

func (s *Server) gameFilesList(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleViewer); err != nil {
		return err
	}
	scope, _, err := s.fileScope(r.PathValue("id"))
	if err != nil {
		return err
	}
	list, err := s.app.Agent.FsList(r.Context(), scope, r.URL.Query().Get("path"))
	if err != nil {
		return agentFailure(err)
	}
	writeJSON(w, http.StatusOK, list)
	return nil
}

func (s *Server) gameFileRead(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleViewer); err != nil {
		return err
	}
	scope, _, err := s.fileScope(r.PathValue("id"))
	if err != nil {
		return err
	}
	file, err := s.app.Agent.FsRead(r.Context(), scope, r.URL.Query().Get("path"))
	if err != nil {
		return agentFailure(err)
	}
	writeJSON(w, http.StatusOK, file)
	return nil
}

// gameFileDownload streams through a pipe, so the response writer is only
// touched inside this handler while the agent feeds it.
func (s *Server) gameFileDownload(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleViewer); err != nil {
		return err
	}
	path := r.URL.Query().Get("path")
	if path == "" {
		return &core.GameInvalid{Message: "Say which file to download."}
	}
	scope, _, err := s.fileScope(r.PathValue("id"))
	if err != nil {
		return err
	}
	reader, writer := io.Pipe()
	stop, err := s.app.Agent.FsDownload(r.Context(), scope, path, core.DownloadHandlers{
		OnData:  func(data []byte) { _, _ = writer.Write(data) },
		OnEnd:   func() { _ = writer.Close() },
		OnError: func(err error) { _ = writer.CloseWithError(err) },
	})
	if err != nil {
		return agentFailure(err)
	}
	defer stop()
	name := sanitizeFileName(path)
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", `attachment; filename="`+name+`"`)
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, reader)
	return nil
}

func sanitizeFileName(path string) string {
	name := path
	for i := len(path) - 1; i >= 0; i-- {
		if path[i] == '/' {
			name = path[i+1:]
			break
		}
	}
	if name == "" {
		name = "file"
	}
	out := make([]rune, 0, len(name))
	for _, r := range name {
		ok := r >= 'A' && r <= 'Z' || r >= 'a' && r <= 'z' || r >= '0' && r <= '9' ||
			r == '.' || r == '_' || r == '-'
		if ok {
			out = append(out, r)
		} else {
			out = append(out, '_')
		}
	}
	return string(out)
}

func (s *Server) gameFileWrite(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleOperator)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	var body wire.WriteFileRequest
	if err := decodeBody(r, &body); err != nil {
		return err
	}
	if body.Path == "" || len(body.Path) > 4096 {
		return badRequest("VALIDATION_FAILED", "Say which file to write.")
	}
	if len(body.Content) > 2*1024*1024 {
		return badRequest("VALIDATION_FAILED", "The file is too large to edit here.")
	}
	if err := s.allowFileWrite(r.PathValue("id")); err != nil {
		return err
	}
	scope, _, err := s.fileScope(r.PathValue("id"))
	if err != nil {
		return err
	}
	createBackup := body.CreateBackup == nil || *body.CreateBackup
	backup, err := s.app.Agent.FsWrite(r.Context(), scope, body.Path, body.Content, createBackup)
	if err != nil {
		return agentFailure(err)
	}
	result := map[string]any{"ok": true}
	if backup != nil {
		result["backupPath"] = *backup
		_ = user
	}
	writeJSON(w, http.StatusOK, result)
	return nil
}

func (s *Server) gameFileOp(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleOperator); err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	var body wire.FileOpRequest
	if err := decodeBody(r, &body); err != nil {
		return err
	}
	if body.Path == "" || len(body.Path) > 4096 {
		return badRequest("VALIDATION_FAILED", "Say which file to change.")
	}
	if body.Op != "mkdir" && body.Op != "delete" && (body.To == "" || len(body.To) > 4096) {
		return badRequest("VALIDATION_FAILED", "Say where it goes.")
	}
	if err := s.allowFileWrite(r.PathValue("id")); err != nil {
		return err
	}
	scope, _, err := s.fileScope(r.PathValue("id"))
	if err != nil {
		return err
	}
	switch body.Op {
	case "mkdir":
		err = s.app.Agent.FsMkdir(r.Context(), scope, body.Path)
	case "rename":
		err = s.app.Agent.FsRename(r.Context(), scope, body.Path, body.To)
	case "delete":
		err = s.app.Agent.FsDelete(r.Context(), scope, body.Path)
	case "zip":
		err = s.app.Agent.FsZip(r.Context(), scope, body.Path, body.To)
	case "unzip":
		err = s.app.Agent.FsUnzip(r.Context(), scope, body.Path, body.To)
	default:
		return badRequest("VALIDATION_FAILED", "That is not a file operation.")
	}
	if err != nil {
		return agentFailure(err)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	return nil
}

// gameFileUpload streams a raw body; buffering a 1 GiB file would be a memory
// hole.
func (s *Server) gameFileUpload(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleOperator); err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	path := r.URL.Query().Get("path")
	if path == "" {
		return &core.GameInvalid{Message: "Say which file to upload."}
	}
	if err := s.allowFileWrite(r.PathValue("id")); err != nil {
		return err
	}
	scope, _, err := s.fileScope(r.PathValue("id"))
	if err != nil {
		return err
	}
	size := r.ContentLength
	limited := http.MaxBytesReader(w, r.Body, 1024*1024*1024+1024)
	if err := s.app.Agent.FsUpload(r.Context(), scope, path, limited, size); err != nil {
		return agentFailure(err)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	return nil
}

// ---- settings: the template's config files, parsed, not raw text ----

func (s *Server) gameConfigRead(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleViewer); err != nil {
		return err
	}
	scope, games, err := s.fileScope(r.PathValue("id"))
	if err != nil {
		return err
	}
	detail, err := games.Detail(r.Context(), r.PathValue("id"))
	if err != nil {
		return err
	}
	var chosen *wire.ConfigFile
	for i := range detail.ConfigFiles {
		if detail.ConfigFiles[i].Path == r.URL.Query().Get("path") {
			chosen = &detail.ConfigFiles[i]
			break
		}
	}
	if chosen == nil && len(detail.ConfigFiles) > 0 {
		chosen = &detail.ConfigFiles[0]
	}
	if chosen == nil {
		return &core.GameInvalid{Message: "This game has no settings file to edit."}
	}
	read, err := s.app.Agent.GameConfigRead(r.Context(), scope, chosen.Path, chosen.Format)
	if err != nil {
		return agentFailure(err)
	}
	writeJSON(w, http.StatusOK, wire.GameConfig{
		Path: chosen.Path, Format: chosen.Format, RestartRequired: chosen.RestartRequired,
		Document: read.Document, Raw: read.Raw, Truncated: read.Truncated,
	})
	return nil
}

func (s *Server) gameConfigWrite(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleOperator); err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	var body wire.UpdateGameConfigRequest
	if err := decodeBody(r, &body); err != nil {
		return err
	}
	scope, games, err := s.fileScope(r.PathValue("id"))
	if err != nil {
		return err
	}
	detail, err := games.Detail(r.Context(), r.PathValue("id"))
	if err != nil {
		return err
	}
	// Only a file the template declares is edited as settings.
	var chosen *wire.ConfigFile
	for i := range detail.ConfigFiles {
		if detail.ConfigFiles[i].Path == body.Path {
			chosen = &detail.ConfigFiles[i]
			break
		}
	}
	if chosen == nil {
		return &core.GameInvalid{Message: "Sett changes settings only in the files this game declares. Use the Files tab to edit other files."}
	}
	for key, value := range body.Values {
		if len(key) > 200 || len(value) > 2000 {
			return badRequest("VALIDATION_FAILED", "A setting name or value is too long.")
		}
	}
	if err := s.allowFileWrite(r.PathValue("id")); err != nil {
		return err
	}
	if err := s.app.Agent.GameConfigWrite(r.Context(), scope, chosen.Path, chosen.Format, body.Values, detail.DataTarget); err != nil {
		return agentFailure(err)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	return nil
}
