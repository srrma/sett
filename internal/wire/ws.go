package wire

// The browser event bus, server to client only. Every frame carries a
// monotonic Seq so a client that sees a gap knows to refetch rather than
// trust its state. One struct serves every event type; event-specific fields
// are pointers so a zero value (progress 0, active false) is still sent.

type WSEvent struct {
	Type string `json:"type"`
	Seq  int64  `json:"seq"`

	ServerTime *int64        `json:"serverTime,omitempty"`
	HostID     *string       `json:"hostId,omitempty"`
	Status     *HostStatus   `json:"status,omitempty"`
	LastSeen   *int64        `json:"lastSeen,omitempty"`
	Sample     *MetricSample `json:"sample,omitempty"`
	AppID      *string       `json:"appId,omitempty"`
	State      *string       `json:"state,omitempty"`
	Health     *string       `json:"health,omitempty"`
	StackID    *string       `json:"stackId,omitempty"`
	Running    *int          `json:"running,omitempty"`
	Total      *int          `json:"total,omitempty"`
	GameID     *string       `json:"gameId,omitempty"`
	Players    *int          `json:"players,omitempty"`
	RuleID     *string       `json:"ruleId,omitempty"`
	Active     *bool         `json:"active,omitempty"`
	Message    *string       `json:"message,omitempty"`
	JobID      *string       `json:"jobId,omitempty"`
	Progress   *float64      `json:"progress,omitempty"`
	Level      *string       `json:"level,omitempty"`
	Code       *string       `json:"code,omitempty"`
}

func strp(s string) *string { return &s }
func intp(i int) *int       { return &i }

// Constructors for the event types, so callers never set a field that does
// not belong to their event.

func HelloEvent(seq, serverTime int64) WSEvent {
	return WSEvent{Type: "hello", Seq: seq, ServerTime: &serverTime}
}

func HostStatusEvent(seq int64, hostID string, status HostStatus, lastSeen int64) WSEvent {
	return WSEvent{Type: "host.status", Seq: seq, HostID: strp(hostID), Status: &status, LastSeen: &lastSeen}
}

func HostMetricsEvent(seq int64, hostID string, sample MetricSample) WSEvent {
	return WSEvent{Type: "host.metrics", Seq: seq, HostID: strp(hostID), Sample: &sample}
}

func AppStateEvent(seq int64, hostID, appID string, state AppState, health *AppHealth) WSEvent {
	event := WSEvent{
		Type: "app.state", Seq: seq, HostID: strp(hostID), AppID: strp(appID), State: strp(string(state)),
	}
	if health != nil {
		event.Health = strp(string(*health))
	}
	return event
}

func StackStateEvent(seq int64, stackID string, running, total int) WSEvent {
	return WSEvent{Type: "stack.state", Seq: seq, StackID: strp(stackID), Running: intp(running), Total: intp(total)}
}

func GameStateEvent(seq int64, gameID, state string, players *int) WSEvent {
	return WSEvent{Type: "game.state", Seq: seq, GameID: strp(gameID), State: strp(state), Players: players}
}

func AlertEvent(seq int64, ruleID string, active bool, message string) WSEvent {
	return WSEvent{Type: "alert", Seq: seq, RuleID: strp(ruleID), Active: &active, Message: strp(message)}
}

func JobEvent(seq int64, jobID, state string, progress float64) WSEvent {
	return WSEvent{Type: "job", Seq: seq, JobID: strp(jobID), State: strp(state), Progress: &progress}
}

func NoticeEvent(seq int64, level, code, message string) WSEvent {
	return WSEvent{Type: "notice", Seq: seq, Level: strp(level), Code: strp(code), Message: strp(message)}
}

// A client may narrow the stream; host.metrics is opt-in.
type WSClientFrame struct {
	Type   string   `json:"type"` // subscribe
	Topics []string `json:"topics"`
}
