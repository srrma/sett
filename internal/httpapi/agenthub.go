package httpapi

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/srrma/hearth/internal/core"
	"github.com/srrma/hearth/internal/ids"
	"github.com/srrma/hearth/internal/security"
	"github.com/srrma/hearth/internal/wire"
)

// AgentHub accepts the outbound WebSocket an agent dials: a pairing handshake,
// then JSON-RPC for control and binary channel frames for streams.
type AgentHub struct {
	db       *sql.DB
	events   *core.EventBus
	registry *core.HostRegistry
	hubKey   security.HubKey
	logger   *slog.Logger

	mu          sync.Mutex
	connections map[string]*liveConnection
}

type liveConnection struct {
	hostID   string
	conn     *rpcConn
	replaced bool
}

type AgentHubOptions struct {
	DB       *sql.DB
	Events   *core.EventBus
	Registry *core.HostRegistry
	HubKey   security.HubKey
	Logger   *slog.Logger
}

func NewAgentHub(options AgentHubOptions) *AgentHub {
	return &AgentHub{
		db: options.DB, events: options.Events, registry: options.Registry,
		hubKey: options.HubKey, logger: options.Logger,
		connections: map[string]*liveConnection{},
	}
}

func headerValue(r *http.Request, name string) string {
	return r.Header.Get(name)
}

type pendingAuth struct {
	mode             string // host, pairing
	hostID           string
	pairingTokenHash string
	pairingName      *string
	publicKeyBase64  string
}

func (h *AgentHub) log(message string, err error) {
	if h.logger != nil {
		if err != nil {
			h.logger.Warn(message, "err", err)
		} else {
			h.logger.Info(message)
		}
	}
}

func (h *AgentHub) Handle(w http.ResponseWriter, r *http.Request) {
	token := headerValue(r, "x-hearth-token")
	key := headerValue(r, "x-hearth-agent-key")
	protocol := headerValue(r, "x-hearth-protocol")
	reject := func() {
		writeJSON(w, http.StatusUnauthorized, wire.NewAPIError(
			"UNAUTHENTICATED", "Hearth did not accept that machine token. Add the machine again.",
		))
	}
	if token == "" || key == "" || protocol != itoa(wire.AgentProtocol) {
		reject()
		return
	}
	if _, ok := security.ParseAgentPublicKey(key); !ok {
		reject()
		return
	}

	auth := pendingAuth{publicKeyBase64: key}
	host, err := core.FindHostByHostTokenHash(h.db, security.HashToken(token))
	if err != nil {
		reject()
		return
	}
	if host != nil {
		if host.AgentPublicKey == nil || *host.AgentPublicKey != key {
			reject()
			return
		}
		auth.mode = "host"
		auth.hostID = host.ID
	} else {
		pairing, err := core.FindPairingToken(h.db, token, nowMs())
		if err != nil || pairing == nil {
			reject()
			return
		}
		auth.mode = "pairing"
		auth.pairingTokenHash = pairing.TokenHash
		auth.pairingName = pairing.Name
	}

	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	conn.SetReadLimit(1024 * 1024)
	ctx := r.Context()
	h.runConnection(ctx, conn, r, auth)
}

// runConnection owns the socket until it closes.
func (h *AgentHub) runConnection(ctx context.Context, ws *websocket.Conn, r *http.Request, auth pendingAuth) {
	defer ws.CloseNow()
	nonceBytes := make([]byte, 32)
	_, _ = rand.Read(nonceBytes)
	nonce := base64.StdEncoding.EncodeToString(nonceBytes)

	sendJSON := func(value any) error {
		encoded, err := json.Marshal(value)
		if err != nil {
			return err
		}
		writeCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		return ws.Write(writeCtx, websocket.MessageText, encoded)
	}

	// The key is public, so naming it proves nothing: the signature over our
	// own nonce is what shows the peer holds the private half.
	if err := sendJSON(wire.AgentHandshake{
		Type: "challenge", Nonce: nonce, HubKey: h.hubKey.PublicKeySSH,
		Signature: security.SignNonce(h.hubKey.Private, nonce),
	}); err != nil {
		return
	}

	handshakeCtx, cancelHandshake := context.WithTimeout(ctx, 15*time.Second)
	defer cancelHandshake()
	kind, data, err := ws.Read(handshakeCtx)
	if err != nil || kind != websocket.MessageText {
		return
	}
	var reply wire.AgentHandshake
	if err := json.Unmarshal(data, &reply); err != nil || reply.Type != "auth" || reply.Nonce != nonce {
		_ = ws.Close(websocket.StatusCode(4401), "bad handshake")
		return
	}
	publicKey, ok := security.ParseAgentPublicKey(auth.publicKeyBase64)
	if !ok || !security.VerifyAgentNonce(publicKey, nonce, reply.Signature) {
		_ = ws.Close(websocket.StatusCode(4401), "bad signature")
		return
	}
	if reply.Host == nil || reply.Host.OS == "" {
		_ = ws.Close(websocket.StatusCode(4401), "bad host info")
		return
	}
	hostInfo := *reply.Host

	var (
		hostID    string
		hostToken string
	)
	if auth.mode == "host" {
		existing, err := core.GetHost(h.db, auth.hostID)
		if err != nil || existing == nil {
			_ = ws.Close(websocket.StatusCode(4404), "host removed")
			return
		}
		hostID = existing.ID
		if err := core.UpdateHostMetadata(h.db, hostID, hostInfo, nowMs()); err != nil {
			return
		}
	} else {
		// Re-check the token right before it is consumed: it may have expired
		// while the socket was opening.
		pairing, err := core.FindPairingTokenByHash(h.db, auth.pairingTokenHash, nowMs())
		if err != nil || pairing == nil {
			_ = ws.Close(websocket.StatusCode(4401), "token expired")
			return
		}
		hostToken = ids.RandomToken()
		// Taken before anything is made with it, so one token can never found two hosts.
		consumed, err := core.ConsumePairingToken(h.db, auth.pairingTokenHash)
		if err != nil || !consumed {
			_ = ws.Close(websocket.StatusCode(4401), "token used")
			return
		}
		name := auth.pairingName
		created, err := core.CreateAgentHost(h.db, core.CreateAgentHostInput{
			Name: name, Metadata: hostInfo, AgentPublicKey: auth.publicKeyBase64,
			HostTokenHash: security.HashToken(hostToken), ProtocolVersion: itoa(wire.AgentProtocol),
		}, nowMs())
		if err != nil {
			h.log("create agent host failed", err)
			return
		}
		hostID = created.ID
		_ = core.WriteAudit(h.db, core.AuditEntry{
			Action: "host.pair", HostID: &hostID, Target: &created.Name,
			Detail: map[string]any{"hostId": hostID, "protocol": itoa(wire.AgentProtocol)},
			IP:     strPointer(remoteIP(r)),
		})
	}

	// A reconnect replaces the old socket for the same host, never inserts a
	// second host.
	h.mu.Lock()
	previous := h.connections[hostID]
	if previous != nil {
		previous.replaced = true
		delete(h.connections, hostID)
	}
	h.mu.Unlock()
	if previous != nil {
		previous.conn.close("replaced by a new connection")
	}

	connCtx, cancelConn := context.WithCancel(ctx)
	var conn *rpcConn
	conn = newRPCConn(ws, connCtx, func() { cancelConn() })
	live := &liveConnection{hostID: hostID, conn: conn}
	h.mu.Lock()
	h.connections[hostID] = live
	h.mu.Unlock()

	ready := wire.AgentHandshake{
		Type: "ready", HostID: hostID, Protocol: wire.AgentProtocol, ServerTime: nowMs(),
	}
	if hostToken != "" {
		ready.HostToken = hostToken
	}
	if err := sendJSON(ready); err != nil {
		h.cleanup(live)
		return
	}
	h.registry.RegisterRemote(hostID, NewRemoteClient(conn))
	_ = core.SetHostStatusWithEvent(h.db, h.events, hostID, wire.HostStatusOnline, nowMs())

	// Heartbeat: a peer that stopped answering is dropped instead of being
	// followed for ever.
	go func() {
		ticker := time.NewTicker(15 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-connCtx.Done():
				return
			case <-ticker.C:
				pingCtx, cancel := context.WithTimeout(connCtx, 10*time.Second)
				err := ws.Ping(pingCtx)
				cancel()
				if err != nil {
					_ = ws.CloseNow()
					return
				}
			}
		}
	}()

	for {
		kind, data, err := ws.Read(connCtx)
		if err != nil {
			break
		}
		conn.handleMessage(kind, data)
	}
	h.cleanup(live)
}

func (h *AgentHub) cleanup(live *liveConnection) {
	h.mu.Lock()
	current := h.connections[live.hostID]
	if current == live {
		delete(h.connections, live.hostID)
	}
	replaced := live.replaced
	h.mu.Unlock()
	live.conn.close("agent socket closed")
	if replaced {
		return
	}
	host, err := core.GetHost(h.db, live.hostID)
	if err != nil || host == nil {
		return
	}
	h.registry.Disconnect(live.hostID)
	lastSeen := int64(0)
	if host.LastSeenAt != nil {
		lastSeen = *host.LastSeenAt
	}
	_ = core.SetHostStatusWithEvent(h.db, h.events, live.hostID, wire.HostStatusOffline, lastSeen)
}

func (h *AgentHub) DisconnectHost(hostID string) {
	h.mu.Lock()
	live := h.connections[hostID]
	delete(h.connections, hostID)
	h.mu.Unlock()
	if live != nil {
		live.replaced = true
		live.conn.close("host removed")
	}
	h.registry.Remove(hostID)
}

func (h *AgentHub) CloseAll() {
	h.mu.Lock()
	all := make([]*liveConnection, 0, len(h.connections))
	for _, live := range h.connections {
		all = append(all, live)
	}
	h.connections = map[string]*liveConnection{}
	h.mu.Unlock()
	for _, live := range all {
		live.replaced = true
		live.conn.close("Hearth is stopping")
	}
}

func (h *AgentHub) ConnectionCount() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.connections)
}

func remoteIP(r *http.Request) string {
	host := r.RemoteAddr
	for i := len(host) - 1; i >= 0; i-- {
		if host[i] == ':' {
			return host[:i]
		}
	}
	return host
}
