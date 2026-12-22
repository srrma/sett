package gametemplates

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
)

// One template plus one set of answers becomes the compose file on disk. This
// is the only place a game's container is described, so the reject rules live
// here too: nothing a template says can make a container privileged or
// publish its console port.

type Answers map[string]any

type Limits struct {
	CPUs     float64 `json:"cpus"`
	MemoryMb int     `json:"memoryMb"`
}

// HostCapacity is what the machine has, so a limit can be refused before
// Docker refuses it.
type HostCapacity struct {
	Cores    int
	MemTotal uint64
}

type GeneratedGame struct {
	Compose string
	// Env: values that are fine to read in the compose file.
	Env map[string]string
	// Secrets: values the compose file only refers to as ${NAME}. They belong
	// in the stack's .env, which is not world-readable.
	Secrets map[string]string
	// Ports: host port for each published template port, keyed by port name.
	Ports  map[string]int
	Limits Limits
	// Files: written into the data folder before the first start.
	Files []SeedFile
}

type RejectedError struct{ Message string }

func (e *RejectedError) Error() string { return e.Message }

func reject(format string, args ...any) error {
	return &RejectedError{Message: fmt.Sprintf(format, args...)}
}

var plainScalar = regexp.MustCompile(`^[A-Za-z0-9_.:/@+-]+$`)
var yamlKeyword = regexp.MustCompile(`^(?i)(true|false|null|yes|no|on|off)$`)

func yamlScalar(value string) string {
	// Compose accepts a quoted scalar for every string; quoting only when
	// needed keeps the generated file readable. A plain scalar never contains
	// `$`. In a quoted one `$$` is Compose's spelling of a literal dollar sign,
	// so an answer such as "Costs $5" is not read as a variable named `5`.
	if plainScalar.MatchString(value) && !yamlKeyword.MatchString(value) {
		return value
	}
	return yamlQuoted(value)
}

// yamlQuoted is always a YAML string: an argv item like "7777" must not become
// a number.
func yamlQuoted(value string) string {
	escaped := strings.ReplaceAll(value, "$", "$$")
	encoded, _ := json.Marshal(escaped)
	return string(encoded)
}

func DefaultAnswers(template *Template) Answers {
	answers := Answers{}
	for _, answer := range template.Answers {
		answers[answer.Key] = answer.Default
	}
	return answers
}

func coerceAnswers(template *Template, input Answers) (Answers, error) {
	answers := Answers{}
	for _, answer := range template.Answers {
		raw, given := input[answer.Key]
		value := raw
		if !given || value == nil || value == "" {
			value = answer.Default
		}
		switch answer.Type {
		case "number":
			number, err := toNumber(value)
			if err != nil {
				return nil, reject("%q must be a number.", answer.Label)
			}
			if answer.Min != nil && number < *answer.Min {
				return nil, reject("%q must be at least %s.", answer.Label, trimNumber(*answer.Min))
			}
			if answer.Max != nil && number > *answer.Max {
				return nil, reject("%q must be at most %s.", answer.Label, trimNumber(*answer.Max))
			}
			answers[answer.Key] = number
		case "boolean":
			answers[answer.Key] = value == true || value == "true"
		default:
			text := valueString(value)
			if answer.Type == "text" {
				if answer.MinLength != nil && len(text) < *answer.MinLength {
					return nil, reject("%q must be at least %d characters.", answer.Label, *answer.MinLength)
				}
				if answer.MaxLength != nil && len(text) > *answer.MaxLength {
					return nil, reject("%q is longer than %d characters.", answer.Label, *answer.MaxLength)
				}
			}
			if answer.Type == "select" {
				offered := false
				for _, option := range answer.Options {
					if option.Value == text {
						offered = true
					}
				}
				if !offered {
					return nil, reject("%q is not one of the offered choices.", answer.Label)
				}
			}
			answers[answer.Key] = text
		}
	}
	return answers, nil
}

func toNumber(value any) (float64, error) {
	switch typed := value.(type) {
	case float64:
		return typed, nil
	case int:
		return float64(typed), nil
	case string:
		return strconv.ParseFloat(typed, 64)
	case json.Number:
		return typed.Float64()
	}
	return 0, fmt.Errorf("not a number")
}

func valueString(value any) string {
	switch typed := value.(type) {
	case string:
		return typed
	case float64:
		return trimNumber(typed)
	case bool:
		if typed {
			return "true"
		}
		return "false"
	default:
		return fmt.Sprint(value)
	}
}

func trimNumber(value float64) string {
	if value == math.Trunc(value) {
		return strconv.FormatInt(int64(value), 10)
	}
	return strconv.FormatFloat(value, 'f', -1, 64)
}

// MaxLimits is the ceiling the spec sets: twice the cores, and all memory but
// 2 GB.
func MaxLimits(host HostCapacity) (Limits, bool) {
	if host.Cores <= 0 || host.MemTotal == 0 {
		return Limits{}, false
	}
	return Limits{CPUs: float64(host.Cores * 2), MemoryMb: int(host.MemTotal/(1024*1024)) - 2048}, true
}

func ValidateLimits(template *Template, limits Limits, host *HostCapacity) (Limits, error) {
	if math.IsNaN(limits.CPUs) || math.IsInf(limits.CPUs, 0) || limits.CPUs <= 0 {
		return Limits{}, reject("Choose how much of the processor the server may use.")
	}
	if limits.MemoryMb < template.Memory.MinMb {
		return Limits{}, reject("%s needs at least %d GB of memory.", template.Name, (template.Memory.MinMb+1023)/1024)
	}
	cpus := math.Round(limits.CPUs*2) / 2
	if cpus < 0.5 {
		return Limits{}, reject("Give the server at least half a processor core.")
	}
	if host != nil {
		if ceiling, ok := MaxLimits(*host); ok {
			if cpus > ceiling.CPUs {
				return Limits{}, reject("This machine has %d cores, so a server may use at most %s.", host.Cores, trimNumber(ceiling.CPUs))
			}
			if limits.MemoryMb > ceiling.MemoryMb {
				return Limits{}, reject("This machine has %d GB of memory. Leave 2 GB for the system and choose at most %d MB.",
					host.MemTotal/(1024*1024*1024), ceiling.MemoryMb)
			}
		}
	}
	return Limits{CPUs: cpus, MemoryMb: limits.MemoryMb}, nil
}

// HeapMb is the heap the game gets, and the rest the JVM and the OS need.
func HeapMb(template *Template, memoryMb int) int {
	return max(1024, memoryMb-template.Memory.HeapOverheadMb)
}

// HostPorts is the host port of every template port, keyed by name. The first
// port takes the chosen game port and each further distinct container port
// takes the next number up. Two entries on the same container port (tcp and
// udp) share one.
func HostPorts(template *Template, gamePort int) (map[string]int, error) {
	if gamePort < 1 || gamePort > 65535 {
		return nil, reject("Choose a port between 1 and 65535.")
	}
	ports := map[string]int{}
	byContainer := map[int]int{}
	next := gamePort
	for _, port := range template.Ports {
		if shared, ok := byContainer[port.Container]; ok {
			ports[port.Name] = shared
			continue
		}
		if next > 65535 {
			return nil, reject("%s needs %d ports, and %d leaves no room for all of them. Choose a lower port.",
				template.Name, len(template.Ports), gamePort)
		}
		ports[port.Name] = next
		byContainer[port.Container] = next
		next++
	}
	return ports, nil
}

type GenerateInput struct {
	Template *Template
	Slug     string
	Answers  Answers
	Limits   Limits
	GamePort int
	// Secrets already known, so regenerating the file does not change them.
	Secrets map[string]string
	Host    *HostCapacity
}

type keyValue struct {
	Key   string
	Value string
}

func GenerateGame(input GenerateInput) (GeneratedGame, error) {
	template := input.Template
	limits, err := ValidateLimits(template, input.Limits, input.Host)
	if err != nil {
		return GeneratedGame{}, err
	}
	answers, err := coerceAnswers(template, input.Answers)
	if err != nil {
		return GeneratedGame{}, err
	}
	env := map[string]string{}
	secrets := map[string]string{}
	ordered := []keyValue{}
	secretKeys := map[string]bool{}

	set := func(entry EnvEntry, value string) {
		if entry.Secret {
			secrets[entry.Key] = value
			secretKeys[entry.Key] = true
		} else {
			env[entry.Key] = value
		}
		ordered = append(ordered, keyValue{Key: entry.Key, Value: value})
	}

	for _, entry := range template.Env {
		switch {
		case entry.From == "limit":
			format := entry.Format
			if format == "" {
				format = "{mb}M"
			}
			set(entry, strings.ReplaceAll(format, "{mb}", strconv.Itoa(limits.MemoryMb)))
		case entry.From == "heap":
			format := entry.Format
			if format == "" {
				format = "{mb}M"
			}
			set(entry, strings.ReplaceAll(format, "{mb}", strconv.Itoa(HeapMb(template, limits.MemoryMb))))
		case strings.HasPrefix(entry.From, "answer:"):
			key := strings.TrimPrefix(entry.From, "answer:")
			value, ok := answers[key]
			if !ok {
				if !entry.Optional {
					fallback := ""
					if entry.Default != nil {
						fallback = *entry.Default
					}
					set(entry, fallback)
				}
				continue
			}
			set(entry, valueString(value))
		case entry.Generate == "secret32":
			value := input.Secrets[entry.Key]
			if value == "" {
				value = randomSecret()
			}
			secrets[entry.Key] = value
			secretKeys[entry.Key] = true
			ordered = append(ordered, keyValue{Key: entry.Key, Value: value})
		case entry.Value != nil:
			set(entry, *entry.Value)
		}
	}

	ports, err := HostPorts(template, input.GamePort)
	if err != nil {
		return GeneratedGame{}, err
	}

	if services, ok := template.Compose["services"].(map[string]any); ok {
		if common, ok := services["server"].(map[string]any); ok {
			if truthy(common["privileged"]) || common["network_mode"] != nil || common["pid"] != nil || common["ipc"] != nil {
				return GeneratedGame{}, reject("That template asks for more access than a game may have.")
			}
		}
	}

	lines := []string{"services:", "  server:", "    image: " + yamlScalar(template.Image)}
	lines = append(lines, "    container_name: "+yamlScalar("hearth-"+input.Slug))
	lines = append(lines, "    restart: unless-stopped")
	lines = append(lines, `    security_opt: ["no-new-privileges:true"]`)
	lines = append(lines, "    pids_limit: 512")
	lines = append(lines, fmt.Sprintf("    stop_grace_period: %ds", template.StopGraceSeconds))
	if template.TTY {
		lines = append(lines, "    tty: true")
	}
	if template.StdinOpen {
		lines = append(lines, "    stdin_open: true")
	}
	lines = append(lines, "    ports:")
	for _, port := range template.Ports {
		hostPort := ports[port.Name]
		if port.Loopback {
			lines = append(lines, fmt.Sprintf(`      - "127.0.0.1:%d:%d/%s"`, hostPort, port.Container, port.Protocol))
		} else {
			lines = append(lines, fmt.Sprintf(`      - "%d:%d/%s"`, hostPort, port.Container, port.Protocol))
		}
	}
	lines = append(lines, "    volumes:")
	lines = append(lines, "      - ./data:"+template.DataTarget)
	for _, mount := range template.Mounts {
		lines = append(lines, "      - ./"+mount.Name+":"+mount.Target)
	}
	if len(template.Command) > 0 {
		lines = append(lines, "    command:")
		for _, word := range template.Command {
			resolved := commandPlaceholder.ReplaceAllStringFunc(word, func(all string) string {
				match := commandPlaceholder.FindStringSubmatch(all)
				return valueString(answers[match[1]])
			})
			lines = append(lines, "      - "+yamlQuoted(resolved))
		}
	}
	if len(ordered) > 0 {
		lines = append(lines, "    environment:")
		for _, entry := range ordered {
			// A secret is written as the variable itself, for Compose to fill
			// in from .env; that name must not go through dollar escaping.
			if secretKeys[entry.Key] {
				lines = append(lines, "      "+entry.Key+": ${"+entry.Key+"}")
			} else {
				lines = append(lines, "      "+entry.Key+": "+yamlScalar(entry.Value))
			}
		}
	}
	lines = append(lines,
		"    deploy:",
		"      resources:",
		"        limits:",
		fmt.Sprintf(`          cpus: "%s"`, trimNumber(limits.CPUs)),
		fmt.Sprintf("          memory: %dM", limits.MemoryMb),
		// Compose v5 refuses a service-level pids_limit that the deploy block
		// does not repeat, even though both say the same thing.
		"          pids: 512",
		fmt.Sprintf("    mem_limit: %dM", limits.MemoryMb),
		"    cpus: "+trimNumber(limits.CPUs),
	)
	if len(template.Capabilities.CapAdd) > 0 {
		lines = append(lines, "    cap_add:")
		for _, capability := range template.Capabilities.CapAdd {
			lines = append(lines, "      - "+capability)
		}
	}
	if len(template.Capabilities.ExtraHosts) > 0 {
		lines = append(lines, "    extra_hosts:")
		for _, host := range template.Capabilities.ExtraHosts {
			lines = append(lines, "      - "+yamlScalar(host))
		}
	}
	lines = append(lines, "    labels:", `      hearth.managed: "true"`)

	return GeneratedGame{
		Compose: strings.Join(lines, "\n") + "\n",
		Env:     env,
		Secrets: secrets,
		Ports:   ports,
		Limits:  limits,
		Files:   template.SeedFiles,
	}, nil
}

func randomSecret() string {
	buf := make([]byte, 24)
	if _, err := rand.Read(buf); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(buf)
}
