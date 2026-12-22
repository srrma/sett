// Command hearth-agent connects a machine to Hearth. It never listens: it
// dials out to the hub, so a homelab needs no inbound port.
package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/srrma/hearth/internal/agent"
	"github.com/srrma/hearth/internal/agent/collect"
	"github.com/srrma/hearth/internal/agent/docker"
	"github.com/srrma/hearth/internal/agentlink"
	"github.com/srrma/hearth/internal/wire"
)

type command struct {
	kind         string // run, version, help, error
	hub          string
	token        string
	hubKey       string
	dataDir      string
	acceptNewHub bool
	message      string
}

func envValue(key string) string { return strings.TrimSpace(os.Getenv(key)) }

func envOr(key, fallback string) string {
	if value := envValue(key); value != "" {
		return value
	}
	return fallback
}

// parseArgs: the service and the container image start the agent with no
// arguments and everything in the environment; with neither, there is nothing
// to do.
func parseArgs(argv []string) command {
	if len(argv) == 0 && envValue("HEARTH_AGENT_HUB") == "" {
		return command{kind: "help"}
	}
	for _, arg := range argv {
		if arg == "--version" || arg == "-v" {
			return command{kind: "version"}
		}
	}
	for _, arg := range argv {
		if arg == "--help" || arg == "-h" {
			return command{kind: "help"}
		}
	}
	result := command{
		hub:          envValue("HEARTH_AGENT_HUB"),
		token:        envValue("HEARTH_AGENT_TOKEN"),
		hubKey:       envValue("HEARTH_AGENT_HUB_KEY"),
		dataDir:      envOr("HEARTH_AGENT_DATA_DIR", "/var/lib/hearth-agent"),
		acceptNewHub: os.Getenv("HEARTH_AGENT_ACCEPT_NEW_HUB") == "1",
	}
	for index := 0; index < len(argv); index++ {
		arg := argv[index]
		if arg == "--accept-new-hub" {
			result.acceptNewHub = true
			continue
		}
		if arg != "--hub" && arg != "--token" && arg != "--key" && arg != "--data-dir" {
			return command{kind: "error", message: fmt.Sprintf("The agent does not know the option %q.", arg)}
		}
		if index+1 >= len(argv) || strings.HasPrefix(argv[index+1], "--") {
			return command{kind: "error", message: "The " + arg + " option needs a value."}
		}
		index++
		value := argv[index]
		switch arg {
		case "--hub":
			result.hub = value
		case "--token":
			result.token = value
		case "--key":
			result.hubKey = value
		case "--data-dir":
			result.dataDir = value
		}
	}
	if result.hub == "" {
		return command{kind: "error", message: "Say where Hearth is with --hub, for example --hub http://192.168.1.20:8080."}
	}
	if result.token == "" {
		return command{kind: "error", message: "Say which pairing token to use with --token."}
	}
	result.kind = "run"
	return result
}

const helpText = `Hearth agent

Usage:
  hearth-agent --hub <url> --token <token> [--key <hub-key>] [--accept-new-hub]

Options:
  --hub <url>         address of Hearth, for example http://192.168.1.20:8080
  --token <token>     one-use pairing token from the Add machine dialog
  --key <key>         Hearth's public key shown in the install command
  --accept-new-hub    trust a new hub key after reinstalling Hearth
  --data-dir <dir>    where the agent keeps its key (default /var/lib/hearth-agent)
  -v, --version       show the agent version
  -h, --help          show this message`

func banner() string {
	return fmt.Sprintf("hearth-agent %s (agent protocol %d)", wire.Version, wire.AgentProtocol)
}

func main() {
	os.Exit(run(os.Args[1:]))
}

func run(argv []string) int {
	parsed := parseArgs(argv)
	switch parsed.kind {
	case "version":
		fmt.Println(banner())
		return 0
	case "help":
		fmt.Println(helpText)
		return 0
	case "error":
		fmt.Fprintln(os.Stderr, parsed.message)
		return 2
	}
	return runAgent(parsed)
}

func runAgent(parsed command) int {
	socketPath := envValue("HEARTH_DOCKER_SOCKET")
	dockerOptions := docker.Options{SocketPath: socketPath}
	stacksDir := envOr("HEARTH_STACKS_DIR", "/opt/hearth/stacks")
	runtimeFactory := func() *agent.Runtime {
		return agent.NewRuntime(agent.RuntimeOptions{
			Collector: collect.NewCollector(collect.DefaultPaths(), 0),
			Docker:    docker.NewClient(dockerOptions),
			StacksDir: stacksDir,
			DataDir:   parsed.dataDir,
			// The remote agent has no database; core sends the stack name with
			// each scope.
			StackForGame: func(string) (string, bool) { return "", false },
		})
	}
	link, err := agentlink.New(agentlink.Options{
		Hub: parsed.hub, Token: parsed.token, HubKey: parsed.hubKey, DataDir: parsed.dataDir,
		AcceptNewHub: parsed.acceptNewHub, Runtime: runtimeFactory,
		Log:       func(line string) { fmt.Println("hearth-agent: " + line) },
		Reconnect: true,
	})
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	fmt.Println(banner())
	link.Start()

	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGINT, syscall.SIGTERM)
	<-signals
	link.Stop()
	return 0
}

var _ = context.Background
