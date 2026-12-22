package core

import (
	"context"
	"database/sql"
	"encoding/json"
	"sync"
	"time"

	"github.com/srrma/hearth/internal/ids"
	"github.com/srrma/hearth/internal/wire"
)

type AlertMeta struct {
	UserID *string
	IP     *string
}

type AlertRuleNotFound struct{}

func (e *AlertRuleNotFound) Error() string {
	return "That alert rule is not here. It may have been removed."
}

type AlertRuleInput struct {
	Metric     wire.AlertMetric
	Comparison string
	Threshold  float64
	ForS       int
	Level      wire.AlertLevel
	Enabled    bool
}

type alertRuleRow struct {
	ID         string
	Metric     string
	Comparison string
	Threshold  float64
	ForS       int
	Level      string
	Enabled    bool
	Builtin    bool
	CreatedAt  int64
}

const alertRuleColumns = `id, metric, comparison, threshold, for_s, level, enabled, builtin, created_at`

func scanAlertRule(row rowScanner) (*alertRuleRow, error) {
	var (
		rule             alertRuleRow
		enabled, builtin int
	)
	if err := row.Scan(&rule.ID, &rule.Metric, &rule.Comparison, &rule.Threshold, &rule.ForS,
		&rule.Level, &enabled, &builtin, &rule.CreatedAt); err != nil {
		return nil, err
	}
	rule.Enabled = enabled == 1
	rule.Builtin = builtin == 1
	return &rule, nil
}

func alertRuleToWire(row *alertRuleRow) wire.AlertRule {
	return wire.AlertRule{
		ID: row.ID, Metric: wire.AlertMetric(row.Metric), Comparison: row.Comparison,
		Threshold: row.Threshold, ForS: row.ForS, Level: wire.AlertLevel(row.Level),
		Enabled: row.Enabled, Builtin: row.Builtin,
	}
}

type AlertLabel struct {
	Label string
	Unit  string
	Read  func(row *metricRow) *float64
}

func ptrFloat(value float64) *float64 { return &value }

// AlertLabels is the metric name to how it is read from one sample.
var AlertLabels = map[string]AlertLabel{
	string(wire.AlertCPUPct): {Label: "CPU", Unit: "%", Read: func(row *metricRow) *float64 {
		return row.CPUPct
	}},
	string(wire.AlertMemPct): {Label: "Memory", Unit: "%", Read: func(row *metricRow) *float64 {
		if row.MemUsed == nil || row.MemTotal == nil || *row.MemTotal == 0 {
			return nil
		}
		return ptrFloat(float64(*row.MemUsed) / float64(*row.MemTotal) * 100)
	}},
	string(wire.AlertSwapPct): {Label: "Swap", Unit: "%", Read: func(row *metricRow) *float64 {
		if row.SwapUsed == nil || row.SwapTotal == nil || *row.SwapTotal == 0 {
			return nil
		}
		return ptrFloat(float64(*row.SwapUsed) / float64(*row.SwapTotal) * 100)
	}},
	string(wire.AlertDiskPct): {Label: "Disk", Unit: "%", Read: func(row *metricRow) *float64 {
		var disks []wire.DiskPoint
		if row.DiskJSON == nil || json.Unmarshal([]byte(*row.DiskJSON), &disks) != nil || len(disks) == 0 {
			return nil
		}
		highest := disks[0].Pct
		for _, disk := range disks[1:] {
			if disk.Pct > highest {
				highest = disk.Pct
			}
		}
		return &highest
	}},
	string(wire.AlertTempC): {Label: "Temperature", Unit: " °C", Read: func(row *metricRow) *float64 {
		return row.TempC
	}},
	string(wire.AlertOffline): {Label: "Offline", Read: func(row *metricRow) *float64 { return nil }},
}

type defaultRule struct {
	AlertRuleInput
	Builtin bool
}

// DefaultRules are the rules the product starts with, seeded once and then
// owned by the user.
var DefaultRules = []defaultRule{
	{AlertRuleInput{Metric: wire.AlertCPUPct, Comparison: "gt", Threshold: 90, ForS: 300, Level: wire.AlertWarning, Enabled: true}, true},
	{AlertRuleInput{Metric: wire.AlertMemPct, Comparison: "gt", Threshold: 92, ForS: 300, Level: wire.AlertWarning, Enabled: true}, true},
	{AlertRuleInput{Metric: wire.AlertSwapPct, Comparison: "gt", Threshold: 50, ForS: 600, Level: wire.AlertWarning, Enabled: true}, true},
	{AlertRuleInput{Metric: wire.AlertDiskPct, Comparison: "gt", Threshold: 90, ForS: 600, Level: wire.AlertWarning, Enabled: true}, true},
	{AlertRuleInput{Metric: wire.AlertTempC, Comparison: "gt", Threshold: 85, ForS: 120, Level: wire.AlertCritical, Enabled: true}, true},
	{AlertRuleInput{Metric: wire.AlertOffline, Comparison: "gt", Threshold: 0, ForS: 90, Level: wire.AlertCritical, Enabled: true}, true},
}

const (
	seededKey    = "alert_rules_seeded"
	sampleWindow = 10 * 60 * 1000
)

type metricRow struct {
	TS        int64
	CPUPct    *float64
	MemUsed   *uint64
	MemTotal  *uint64
	SwapUsed  *uint64
	SwapTotal *uint64
	TempC     *float64
	DiskJSON  *string
}

type AlertService struct {
	db            DB
	notifications *NotificationService
	now           func() int64
}

func NewAlertService(db DB, notifications *NotificationService, now func() int64) (*AlertService, error) {
	if now == nil {
		now = defaultNowMs
	}
	service := &AlertService{db: db, notifications: notifications, now: now}
	if err := service.seed(); err != nil {
		return nil, err
	}
	return service, nil
}

func (s *AlertService) seed() error {
	if HasSetting(s.db, seededKey) {
		return nil
	}
	for _, rule := range DefaultRules {
		enabled := 0
		if rule.Enabled {
			enabled = 1
		}
		builtin := 0
		if rule.Builtin {
			builtin = 1
		}
		if _, err := s.db.Exec(
			`INSERT INTO alert_rules (id, metric, comparison, threshold, for_s, level, enabled, builtin, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			ids.NewID(), rule.Metric, rule.Comparison, rule.Threshold, rule.ForS, rule.Level,
			enabled, builtin, s.now(),
		); err != nil {
			return err
		}
	}
	return SetSetting(s.db, seededKey, itoaInt(s.now()))
}

func (s *AlertService) ruleOf(id string) (*alertRuleRow, error) {
	row := s.db.QueryRow(`SELECT `+alertRuleColumns+` FROM alert_rules WHERE id = ?`, id)
	rule, err := scanAlertRule(row)
	if err == sql.ErrNoRows || rule == nil {
		return nil, &AlertRuleNotFound{}
	}
	return rule, err
}

func (s *AlertService) ListRules() ([]wire.AlertRule, error) {
	rows, err := s.db.Query(`SELECT ` + alertRuleColumns + ` FROM alert_rules`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []wire.AlertRule{}
	for rows.Next() {
		rule, err := scanAlertRule(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, alertRuleToWire(rule))
	}
	return out, rows.Err()
}

func (s *AlertService) CreateRule(input wire.AlertRuleRequest, meta AlertMeta) (wire.AlertRule, error) {
	comparison := "gt"
	if input.Comparison != nil {
		comparison = *input.Comparison
	}
	forS := 300
	if input.ForS != nil {
		forS = *input.ForS
	}
	level := wire.AlertWarning
	if input.Level != nil {
		level = *input.Level
	}
	enabled := true
	if input.Enabled != nil {
		enabled = *input.Enabled
	}
	id := ids.NewID()
	enabledValue := 0
	if enabled {
		enabledValue = 1
	}
	if _, err := s.db.Exec(
		`INSERT INTO alert_rules (id, metric, comparison, threshold, for_s, level, enabled, builtin, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
		id, input.Metric, comparison, input.Threshold, forS, level, enabledValue, s.now(),
	); err != nil {
		return wire.AlertRule{}, err
	}
	target := string(input.Metric)
	_ = WriteAudit(s.db, AuditEntry{
		UserID: meta.UserID, Action: "alert-rule.create", Target: &target,
		Detail: map[string]any{"ruleId": id, "threshold": input.Threshold}, IP: meta.IP,
	})
	rule, err := s.ruleOf(id)
	if err != nil {
		return wire.AlertRule{}, err
	}
	return alertRuleToWire(rule), nil
}

func (s *AlertService) UpdateRule(id string, input wire.AlertRuleRequest, meta AlertMeta) (wire.AlertRule, error) {
	rule, err := s.ruleOf(id)
	if err != nil {
		return wire.AlertRule{}, err
	}
	comparison := rule.Comparison
	if input.Comparison != nil {
		comparison = *input.Comparison
	}
	forS := rule.ForS
	if input.ForS != nil {
		forS = *input.ForS
	}
	level := rule.Level
	if input.Level != nil {
		level = string(*input.Level)
	}
	enabled := rule.Enabled
	if input.Enabled != nil {
		enabled = *input.Enabled
	}
	enabledValue := 0
	if enabled {
		enabledValue = 1
	}
	if _, err := s.db.Exec(
		`UPDATE alert_rules SET metric = ?, comparison = ?, threshold = ?, for_s = ?, level = ?, enabled = ? WHERE id = ?`,
		input.Metric, comparison, input.Threshold, forS, level, enabledValue, id,
	); err != nil {
		return wire.AlertRule{}, err
	}
	_ = WriteAudit(s.db, AuditEntry{
		UserID: meta.UserID, Action: "alert-rule.update", Target: &rule.Metric,
		Detail: map[string]any{"ruleId": id}, IP: meta.IP,
	})
	updated, err := s.ruleOf(id)
	if err != nil {
		return wire.AlertRule{}, err
	}
	return alertRuleToWire(updated), nil
}

func (s *AlertService) RemoveRule(id string, meta AlertMeta) error {
	rule, err := s.ruleOf(id)
	if err != nil {
		return err
	}
	if _, err := s.db.Exec(`DELETE FROM alert_rules WHERE id = ?`, id); err != nil {
		return err
	}
	if _, err := s.db.Exec(`DELETE FROM alert_state WHERE rule_id = ?`, id); err != nil {
		return err
	}
	return WriteAudit(s.db, AuditEntry{
		UserID: meta.UserID, Action: "alert-rule.remove", Target: &rule.Metric,
		Detail: map[string]any{"ruleId": id}, IP: meta.IP,
	})
}

type alertStateRow struct {
	RuleID         string
	HostID         string
	Status         string
	Since          int64
	LastValue      *float64
	LastNotifiedAt *int64
}

func (s *AlertService) stateOf(ruleID, hostID string) (*alertStateRow, error) {
	var (
		state        alertStateRow
		lastValue    sql.NullFloat64
		lastNotified sql.NullInt64
	)
	err := s.db.QueryRow(
		`SELECT rule_id, host_id, status, since, last_value, last_notified_at
		 FROM alert_state WHERE rule_id = ? AND host_id = ?`, ruleID, hostID,
	).Scan(&state.RuleID, &state.HostID, &state.Status, &state.Since, &lastValue, &lastNotified)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if lastValue.Valid {
		value := lastValue.Float64
		state.LastValue = &value
	}
	if lastNotified.Valid {
		value := lastNotified.Int64
		state.LastNotifiedAt = &value
	}
	return &state, nil
}

func (s *AlertService) Active() ([]wire.ActiveAlert, error) {
	rows, err := s.db.Query(
		`SELECT st.rule_id, st.host_id, st.status, st.since, st.last_value, r.metric, r.threshold, r.level
		 FROM alert_state st JOIN alert_rules r ON r.id = st.rule_id WHERE st.status != 'ok'`,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []wire.ActiveAlert{}
	for rows.Next() {
		var (
			alert     wire.ActiveAlert
			lastValue sql.NullFloat64
		)
		if err := rows.Scan(&alert.RuleID, &alert.HostID, &alert.Status, &alert.Since,
			&lastValue, &alert.Metric, &alert.Threshold, &alert.Level); err != nil {
			return nil, err
		}
		if lastValue.Valid {
			value := lastValue.Float64
			alert.Value = &value
		}
		out = append(out, alert)
	}
	return out, rows.Err()
}

func (s *AlertService) valueFor(metric, hostID, hostStatus string) *float64 {
	if metric == string(wire.AlertOffline) {
		if hostStatus == string(wire.HostStatusOffline) {
			return ptrFloat(1)
		}
		return ptrFloat(0)
	}
	label, ok := AlertLabels[metric]
	if !ok || label.Read == nil {
		return nil
	}
	var (
		row                                               metricRow
		cpu, memUsed, memTotal, swapUsed, swapTotal, temp sql.NullFloat64
		diskJSON                                          sql.NullString
	)
	err := s.db.QueryRow(
		`SELECT ts, cpu_pct, mem_used, mem_total, swap_used, swap_total, temp_c, disk_json
		 FROM metric_samples WHERE host_id = ? ORDER BY ts DESC LIMIT 1`, hostID,
	).Scan(&row.TS, &cpu, &memUsed, &memTotal, &swapUsed, &swapTotal, &temp, &diskJSON)
	if err != nil {
		return nil
	}
	// A stale sample is not a current reading; the window below decides.
	if s.now()-row.TS > sampleWindow {
		return nil
	}
	row.CPUPct = floatPtr(cpu)
	row.MemUsed = uintPtr(memUsed)
	row.MemTotal = uintPtr(memTotal)
	row.SwapUsed = uintPtr(swapUsed)
	row.SwapTotal = uintPtr(swapTotal)
	row.TempC = floatPtr(temp)
	row.DiskJSON = strPtr(diskJSON)
	return label.Read(&row)
}

func floatPtr(value sql.NullFloat64) *float64 {
	if !value.Valid {
		return nil
	}
	v := value.Float64
	return &v
}

func uintPtr(value sql.NullFloat64) *uint64 {
	if !value.Valid || value.Float64 < 0 {
		return nil
	}
	v := uint64(value.Float64)
	return &v
}

func (s *AlertService) notifyFired(ctx context.Context, rule *alertRuleRow, host *Host, value float64) {
	info := AlertLabels[rule.Metric]
	label := rule.Metric
	unit := ""
	if info.Label != "" {
		label = info.Label
	}
	unit = info.Unit
	direction := "above"
	if rule.Comparison == "lt" {
		direction = "below"
	}
	message := wire.NotificationMessage{
		Level: wire.AlertLevel(rule.Level),
		Title: host.Name + ": " + label + " is high",
		Body: label + " has been " + direction + " " + trimNumber(rule.Threshold) + unit +
			" for " + itoaInt(int64(rule.ForS)/60) + " minutes (now " + trimNumber(value) + unit + ").",
		Link: "/machines/" + host.ID,
	}
	if s.notifications != nil {
		_, _ = s.notifications.Send(ctx, message)
	}
}

func (s *AlertService) Evaluate(ctx context.Context) error {
	ruleRows, err := s.db.Query(`SELECT ` + alertRuleColumns + ` FROM alert_rules WHERE enabled = 1`)
	if err != nil {
		return err
	}
	var rules []*alertRuleRow
	for ruleRows.Next() {
		if rule, err := scanAlertRule(ruleRows); err == nil {
			rules = append(rules, rule)
		}
	}
	ruleRows.Close()
	if len(rules) == 0 {
		return nil
	}
	hosts, err := ListHosts(s.db)
	if err != nil {
		return err
	}
	at := s.now()
	for _, rule := range rules {
		for _, host := range hosts {
			value := s.valueFor(rule.Metric, host.ID, host.Status)
			state, err := s.stateOf(rule.ID, host.ID)
			if err != nil {
				return err
			}
			if value == nil {
				// Nothing measured is not "recovered": leave a firing alert
				// alone until a real reading says it is over.
				continue
			}
			over := *value > rule.Threshold
			if rule.Comparison == "lt" {
				over = *value < rule.Threshold
			}
			if !over {
				if state != nil && state.Status != "ok" {
					if _, err := s.db.Exec(
						`UPDATE alert_state SET status = 'ok', since = ?, last_value = ? WHERE rule_id = ? AND host_id = ?`,
						at, *value, rule.ID, host.ID,
					); err != nil {
						return err
					}
					if state.Status == "firing" && s.notifications != nil {
						info := AlertLabels[rule.Metric]
						label := rule.Metric
						if info.Label != "" {
							label = info.Label
						}
						_, _ = s.notifications.Send(ctx, wire.NotificationMessage{
							Level: wire.AlertInfo,
							Title: host.Name + ": " + label + " is back to normal",
							Body: label + " is " + trimNumber(*value) + info.Unit + ", under the " +
								trimNumber(rule.Threshold) + info.Unit + " limit.",
							Link: "/machines/" + host.ID,
						})
					}
				}
				continue
			}
			if state == nil {
				firesNow := rule.ForS <= 0
				status := "pending"
				var notifiedAt any
				if firesNow {
					status = "firing"
					notifiedAt = at
				}
				if _, err := s.db.Exec(
					`INSERT INTO alert_state (rule_id, host_id, status, since, last_value, last_notified_at)
					 VALUES (?, ?, ?, ?, ?, ?)`, rule.ID, host.ID, status, at, *value, notifiedAt,
				); err != nil {
					return err
				}
				if firesNow {
					s.notifyFired(ctx, rule, host, *value)
				}
				continue
			}
			if state.Status == "pending" {
				if _, err := s.db.Exec(
					`UPDATE alert_state SET last_value = ? WHERE rule_id = ? AND host_id = ?`,
					*value, rule.ID, host.ID,
				); err != nil {
					return err
				}
				if at-state.Since >= int64(rule.ForS)*1000 {
					if _, err := s.db.Exec(
						`UPDATE alert_state SET status = 'firing', last_notified_at = ?, last_value = ? WHERE rule_id = ? AND host_id = ?`,
						at, *value, rule.ID, host.ID,
					); err != nil {
						return err
					}
					s.notifyFired(ctx, rule, host, *value)
				}
				continue
			}
			if state.Status == "firing" {
				if _, err := s.db.Exec(
					`UPDATE alert_state SET last_value = ? WHERE rule_id = ? AND host_id = ?`,
					*value, rule.ID, host.ID,
				); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

func (s *AlertService) Start(ctx context.Context, interval time.Duration) func() {
	if interval == 0 {
		interval = 30 * time.Second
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
				_ = s.Evaluate(ctx)
			}
		}
	}()
	var once sync.Once
	return func() { once.Do(func() { close(stop) }) }
}
