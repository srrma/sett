package httpapi

import (
	"database/sql"
	"encoding/json"
	"net/http"

	"github.com/srrma/hearth/internal/core"
	"github.com/srrma/hearth/internal/wire"
)

var opsRanges = map[string]int64{"1h": 3_600_000, "24h": 86_400_000, "7d": 604_800_000}

func rangeOf(value string) int64 {
	if size, ok := opsRanges[value]; ok {
		return size
	}
	return opsRanges["24h"]
}

func detailOf(raw *string) map[string]any {
	if raw == nil || *raw == "" {
		return nil
	}
	var parsed map[string]any
	if json.Unmarshal([]byte(*raw), &parsed) != nil {
		return nil
	}
	return parsed
}

// ---- monitors ----

func (s *Server) listMonitors(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleViewer); err != nil {
		return err
	}
	monitors, err := s.app.Monitors.List()
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, monitors)
	return nil
}

func (s *Server) createMonitor(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleOperator)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	var body wire.CreateMonitorRequest
	if err := decodeBody(r, &body); err != nil {
		return err
	}
	if name := stringsTrim(body.Name); name == "" || len(name) > 80 {
		return badRequest("VALIDATION_FAILED", "A monitor name is 1 to 80 characters.")
	}
	if body.Target == "" || len(body.Target) > 2000 {
		return badRequest("VALIDATION_FAILED", "A monitor target is 1 to 2000 characters.")
	}
	if body.IntervalS != nil && (*body.IntervalS < 15 || *body.IntervalS > 3600) {
		return badRequest("VALIDATION_FAILED", "The interval is 15 seconds to one hour.")
	}
	if body.Retries != nil && (*body.Retries < 1 || *body.Retries > 10) {
		return badRequest("VALIDATION_FAILED", "Retries are 1 to 10.")
	}
	if body.TimeoutMs != nil && (*body.TimeoutMs < 500 || *body.TimeoutMs > 60_000) {
		return badRequest("VALIDATION_FAILED", "The timeout is 500 ms to 60 s.")
	}
	created, err := s.app.Monitors.Create(r.Context(), body, core.MonitorMeta{UserID: &user.ID, IP: strPointer(s.clientIP(r))})
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusCreated, created)
	return nil
}

func (s *Server) updateMonitor(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleOperator)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	var body wire.UpdateMonitorRequest
	if err := decodeBody(r, &body); err != nil {
		return err
	}
	updated, err := s.app.Monitors.Update(r.Context(), r.PathValue("id"), body,
		core.MonitorMeta{UserID: &user.ID, IP: strPointer(s.clientIP(r))})
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, updated)
	return nil
}

func (s *Server) removeMonitor(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleOperator)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	if err := s.app.Monitors.Remove(r.PathValue("id"),
		core.MonitorMeta{UserID: &user.ID, IP: strPointer(s.clientIP(r))}); err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	return nil
}

func (s *Server) monitorEvents(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleViewer); err != nil {
		return err
	}
	events, err := s.app.Monitors.Events(r.PathValue("id"), rangeOf(r.URL.Query().Get("range")))
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, events)
	return nil
}

func (s *Server) checkMonitor(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleOperator)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	_ = user
	if err := s.app.Monitors.Check(r.Context(), r.PathValue("id")); err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	return nil
}

// ---- alert rules and active alerts ----

func (s *Server) listAlertRules(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleViewer); err != nil {
		return err
	}
	rules, err := s.app.Alerts.ListRules()
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, rules)
	return nil
}

func (s *Server) createAlertRule(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleAdmin)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	var body wire.AlertRuleRequest
	if err := decodeBody(r, &body); err != nil {
		return err
	}
	if !validAlertMetric(body.Metric) {
		return badRequest("VALIDATION_FAILED", "That is not a metric Hearth watches.")
	}
	if body.ForS != nil && (*body.ForS < 0 || *body.ForS > 86_400) {
		return badRequest("VALIDATION_FAILED", "The pending window is 0 to 86400 seconds.")
	}
	created, err := s.app.Alerts.CreateRule(body, core.AlertMeta{UserID: &user.ID, IP: strPointer(s.clientIP(r))})
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusCreated, created)
	return nil
}

func validAlertMetric(metric wire.AlertMetric) bool {
	switch metric {
	case wire.AlertCPUPct, wire.AlertMemPct, wire.AlertSwapPct, wire.AlertDiskPct, wire.AlertTempC, wire.AlertOffline:
		return true
	}
	return false
}

func (s *Server) updateAlertRule(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleAdmin)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	var body wire.AlertRuleRequest
	if err := decodeBody(r, &body); err != nil {
		return err
	}
	if !validAlertMetric(body.Metric) {
		return badRequest("VALIDATION_FAILED", "That is not a metric Hearth watches.")
	}
	updated, err := s.app.Alerts.UpdateRule(r.PathValue("id"), body,
		core.AlertMeta{UserID: &user.ID, IP: strPointer(s.clientIP(r))})
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, updated)
	return nil
}

func (s *Server) removeAlertRule(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleAdmin)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	if err := s.app.Alerts.RemoveRule(r.PathValue("id"),
		core.AlertMeta{UserID: &user.ID, IP: strPointer(s.clientIP(r))}); err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	return nil
}

func (s *Server) activeAlerts(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleViewer); err != nil {
		return err
	}
	alerts, err := s.app.Alerts.Active()
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, alerts)
	return nil
}

// ---- notification channels ----

func (s *Server) listNotifications(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleAdmin); err != nil {
		return err
	}
	channels, err := s.app.Notifications.List()
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, channels)
	return nil
}

func (s *Server) createNotification(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleAdmin)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	var body wire.CreateNotificationRequest
	if err := decodeBody(r, &body); err != nil {
		return err
	}
	if !validNotificationKind(body.Kind) {
		return badRequest("VALIDATION_FAILED", "That is not a kind of channel Hearth sends to.")
	}
	if name := stringsTrim(body.Name); name == "" || len(name) > 80 {
		return badRequest("VALIDATION_FAILED", "A channel name is 1 to 80 characters.")
	}
	created, err := s.app.Notifications.Create(r.Context(), body,
		core.NotificationMeta{UserID: &user.ID, IP: strPointer(s.clientIP(r))})
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusCreated, created)
	return nil
}

func validNotificationKind(kind wire.NotificationKind) bool {
	switch kind {
	case wire.NotifyNtfy, wire.NotifyDiscord, wire.NotifySlack, wire.NotifySMTP,
		wire.NotifyWebhook, wire.NotifyApprise, wire.NotifyTelegram:
		return true
	}
	return false
}

func (s *Server) updateNotification(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleAdmin)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	var body wire.UpdateNotificationRequest
	if err := decodeBody(r, &body); err != nil {
		return err
	}
	updated, err := s.app.Notifications.Update(r.Context(), r.PathValue("id"), body,
		core.NotificationMeta{UserID: &user.ID, IP: strPointer(s.clientIP(r))})
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, updated)
	return nil
}

func (s *Server) removeNotification(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleAdmin)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	if err := s.app.Notifications.Remove(r.PathValue("id"),
		core.NotificationMeta{UserID: &user.ID, IP: strPointer(s.clientIP(r))}); err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	return nil
}

func (s *Server) testNotification(w http.ResponseWriter, r *http.Request) error {
	user, err := s.requireUser(r, wire.RoleAdmin)
	if err != nil {
		return err
	}
	if err := requireCSRF(r); err != nil {
		return err
	}
	result, err := s.app.Notifications.Test(r.Context(), r.PathValue("id"),
		core.NotificationMeta{UserID: &user.ID, IP: strPointer(s.clientIP(r))})
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, result)
	return nil
}

// ---- updates ----

func (s *Server) listUpdates(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleViewer); err != nil {
		return err
	}
	images, err := s.app.Updates.Summary()
	if err != nil {
		return err
	}
	all, err := s.app.Updates.Checks()
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, map[string]any{"count": len(images), "images": images, "all": all})
	return nil
}

// ---- activity feed ----

func (s *Server) listEvents(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.requireUser(r, wire.RoleViewer); err != nil {
		return err
	}
	limit := 50
	if requested, ok := atoi(r.URL.Query().Get("limit")); ok {
		limit = min(200, max(1, requested))
	}
	before := nowMs() + 1
	if requested, ok := atoi64(r.URL.Query().Get("before")); ok {
		before = requested
	}
	rows, err := s.app.DB.Query(
		`SELECT id, ts, action, target, detail, ip FROM audit_log WHERE ts < ? ORDER BY ts DESC LIMIT ?`,
		before, limit,
	)
	if err != nil {
		return err
	}
	defer rows.Close()
	events := []wire.EventEntry{}
	var lastTS int64
	for rows.Next() {
		var (
			entry              wire.EventEntry
			target, detail, ip sql.NullString
		)
		if err := rows.Scan(&entry.ID, &entry.TS, &entry.Action, &target, &detail, &ip); err != nil {
			return err
		}
		entry.Target = strPtrOrNil(target)
		entry.Detail = detailOf(strPtrOrNil(detail))
		entry.IP = strPtrOrNil(ip)
		events = append(events, entry)
		lastTS = entry.TS
	}
	var next *int
	if len(events) == limit {
		value := int(lastTS)
		next = &value
	}
	writeJSON(w, http.StatusOK, wire.EventsResponse{Events: events, Next: next})
	return nil
}

func strPtrOrNil(value sql.NullString) *string {
	if !value.Valid {
		return nil
	}
	v := value.String
	return &v
}

func atoi64(value string) (int64, bool) {
	var result int64
	if value == "" {
		return 0, false
	}
	for _, r := range value {
		if r < '0' || r > '9' {
			return 0, false
		}
		result = result*10 + int64(r-'0')
	}
	return result, true
}

func stringsTrim(value string) string {
	start, end := 0, len(value)
	for start < end && (value[start] == ' ' || value[start] == '\t' || value[start] == '\n' || value[start] == '\r') {
		start++
	}
	for end > start && (value[end-1] == ' ' || value[end-1] == '\t' || value[end-1] == '\n' || value[end-1] == '\r') {
		end--
	}
	return value[start:end]
}
