package httpapi

import (
	"net/http"

	"github.com/srrma/hearth/internal/wire"
)

// AgentHub accepts the outbound WebSocket an agent dials. The full pairing
// handshake lives here; until it is wired, the endpoint answers honestly.
type AgentHub struct{}

// shortcut: the agent link is not implemented yet in the Go rewrite, finish it
// before the next release.
func (h *AgentHub) DisconnectHost(hostID string) {}

func (h *AgentHub) Handle(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusNotImplemented, wire.NewAPIError(
		"AGENT_LINK_UNAVAILABLE", "Adding another machine is not available in this build yet.",
	))
}
