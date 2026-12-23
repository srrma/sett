// Package wire holds the JSON shapes shared by the server, the agent and the
// browser. It is the single source of the wire format.
package wire

// Version is the one release number that covers server, agent and web.
const Version = "0.3.10"

// AgentProtocol is the major protocol version the hub and agent compare
// before they talk.
const AgentProtocol = 1
