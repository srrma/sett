package wire

// The agent link: a pairing handshake, then JSON-RPC 2.0 for control and
// binary channel frames for streams.

const JSONRPCVersion = "2.0"

const AgentSubprotocol = "hearth-agent.v1"

// JSON-RPC error codes Hearth uses on the agent link.
const (
	RPCParseError       = -32700
	RPCInvalidRequest   = -32600
	RPCMethodNotFound   = -32601
	RPCInvalidParams    = -32602
	RPCUpstreamFailure  = -32000
	RPCForbidden        = -32001
	RPCNotFound         = -32002
	RPCConflict         = -32003
	RPCInsufficientDisk = -32004
)

type RPCRequest struct {
	JSONRPC string `json:"jsonrpc"`
	ID      any    `json:"id"`
	Method  string `json:"method"`
	Params  any    `json:"params,omitempty"`
}

type RPCNotification struct {
	JSONRPC string `json:"jsonrpc"`
	Method  string `json:"method"`
	Params  any    `json:"params,omitempty"`
}

type RPCSuccess struct {
	JSONRPC string `json:"jsonrpc"`
	ID      any    `json:"id"`
	Result  any    `json:"result"`
}

type RPCError struct {
	JSONRPC string       `json:"jsonrpc"`
	ID      any          `json:"id"`
	Error   RPCErrorBody `json:"error"`
}

type RPCErrorBody struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
	Data    any    `json:"data,omitempty"`
}

type RPCMessage struct {
	JSONRPC string        `json:"jsonrpc"`
	ID      any           `json:"id,omitempty"`
	Method  string        `json:"method,omitempty"`
	Params  any           `json:"params,omitempty"`
	Result  any           `json:"result,omitempty"`
	Error   *RPCErrorBody `json:"error,omitempty"`
}

// HostInfo is what host.info returns, and what an agent sends when it pairs.
type HostInfo struct {
	OS             string `json:"os"`
	Kernel         string `json:"kernel"`
	Arch           string `json:"arch"`
	CPUModel       string `json:"cpuModel"`
	Cores          int    `json:"cores"`
	MemTotal       uint64 `json:"memTotal"`
	DockerVersion  string `json:"dockerVersion"`
	ComposeVersion string `json:"composeVersion"`
	Hostname       string `json:"hostname"`
}

// The challenge carries the hub's signature over the nonce. It is optional
// only so that an agent on first contact still understands an older hub; an
// agent that already trusts a hub key refuses a challenge without one.
type AgentHandshake struct {
	Type       string    `json:"type"` // challenge, auth, ready
	Nonce      string    `json:"nonce,omitempty"`
	HubKey     string    `json:"hubKey,omitempty"`
	Signature  string    `json:"signature,omitempty"`
	Host       *HostInfo `json:"host,omitempty"`
	HostID     string    `json:"hostId,omitempty"`
	Protocol   int       `json:"protocol,omitempty"`
	ServerTime int64     `json:"serverTime,omitempty"`
	HostToken  string    `json:"hostToken,omitempty"`
}

// Stream control frames travel as JSON text beside JSON-RPC on an agent
// link. Data is a binary frame whose first four bytes are the channel id.
type AgentChannelClientFrame struct {
	T       string `json:"t"` // resize, in, end, close
	Channel uint32 `json:"channel"`
	Cols    int    `json:"cols,omitempty"`
	Rows    int    `json:"rows,omitempty"`
	D       string `json:"d,omitempty"`
	Confirm bool   `json:"confirm,omitempty"`
}

type AgentChannelServerFrame struct {
	T       string `json:"t"` // ready, out, info, line, error, exit
	Channel uint32 `json:"channel"`
	Mode    string `json:"mode,omitempty"`
	Echo    bool   `json:"echo,omitempty"`
	D       string `json:"d,omitempty"`
	Stream  string `json:"stream,omitempty"`
	Text    string `json:"text,omitempty"`
	// Code is a string on an error frame and a number on an exit frame, the
	// same field name the browser expects for both.
	Code    any    `json:"code,omitempty"`
	Message string `json:"message,omitempty"`
	Reason  string `json:"reason,omitempty"`
}

type RPCCancel struct {
	JSONRPC string `json:"jsonrpc"`
	Method  string `json:"method"`
	Params  struct {
		ID any `json:"id"`
	} `json:"params"`
}
