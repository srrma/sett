// Package gametemplates describes a game as data, never code: one JSON file
// names the image, the ports, the console and the answers the create wizard
// asks. Adding a game is adding a file.
package gametemplates

import (
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
)

//go:embed templates/*.json
var templateFiles embed.FS

type Memory struct {
	MinMb          int `json:"minMb"`
	DefaultMb      int `json:"defaultMb"`
	RecommendedMb  int `json:"recommendedMb"`
	HeapOverheadMb int `json:"heapOverheadMb"`
}

type Port struct {
	Name      string `json:"name"`
	Container int    `json:"container"`
	Protocol  string `json:"protocol"`
	Required  *bool  `json:"required,omitempty"`
	// Loopback: bound to 127.0.0.1 only: core reaches it, the network does not.
	Loopback bool   `json:"loopback,omitempty"`
	Label    string `json:"label"`
}

type AnswerOption struct {
	Value string `json:"value"`
	Label string `json:"label"`
}

// Answer is the union of every answer kind; Type decides which fields apply.
type Answer struct {
	Key       string         `json:"key"`
	Type      string         `json:"type"` // text, number, boolean, select, timezone
	Label     string         `json:"label"`
	Default   any            `json:"default"`
	MinLength *int           `json:"minLength,omitempty"`
	MaxLength *int           `json:"maxLength,omitempty"`
	Min       *float64       `json:"min,omitempty"`
	Max       *float64       `json:"max,omitempty"`
	Options   []AnswerOption `json:"options,omitempty"`
}

type EnvEntry struct {
	Key   string  `json:"key"`
	Value *string `json:"value,omitempty"`
	// From is "limit", "heap" or "answer:<key>".
	From     string  `json:"from,omitempty"`
	Format   string  `json:"format,omitempty"`
	Generate string  `json:"generate,omitempty"`
	Secret   bool    `json:"secret,omitempty"`
	Fixed    bool    `json:"fixed,omitempty"`
	Optional bool    `json:"optional,omitempty"`
	Default  *string `json:"default,omitempty"`
}

type Mount struct {
	Name   string `json:"name"`
	Target string `json:"target"`
}

type DataOwner struct {
	UID int `json:"uid"`
	GID int `json:"gid"`
}

type SeedFile struct {
	Path    string `json:"path"`
	Content string `json:"content"`
}

type ConfigFile struct {
	Path            string `json:"path"`
	Format          string `json:"format"`
	RestartRequired bool   `json:"restartRequired"`
}

type Console struct {
	Mode        string   `json:"mode"`
	Transport   string   `json:"transport,omitempty"`
	Port        int      `json:"port,omitempty"`
	PasswordEnv string   `json:"passwordEnv,omitempty"`
	Exec        []string `json:"exec,omitempty"`
	Fallback    string   `json:"fallback,omitempty"`
}

type Players struct {
	Method     string `json:"method"`
	Command    string `json:"command,omitempty"`
	Regex      string `json:"regex,omitempty"`
	CountRegex string `json:"countRegex,omitempty"`
	JoinRegex  string `json:"joinRegex,omitempty"`
	LeaveRegex string `json:"leaveRegex,omitempty"`
}

type Capabilities struct {
	CapAdd     []string `json:"capAdd"`
	Reason     string   `json:"reason,omitempty"`
	ExtraHosts []string `json:"extraHosts"`
}

type GracefulStop struct {
	Commands []string `json:"commands"`
	WaitMs   int      `json:"waitMs"`
}

type BackupCommands struct {
	Before []string `json:"before"`
	After  []string `json:"after"`
}

type Healthcheck struct {
	Type         string `json:"type"`
	Command      string `json:"command,omitempty"`
	IntervalS    int    `json:"intervalS"`
	StartPeriodS int    `json:"startPeriodS"`
}

type Template struct {
	Schema            string         `json:"$schema,omitempty"`
	ID                string         `json:"id"`
	Name              string         `json:"name"`
	Blurb             string         `json:"blurb"`
	Vendor            string         `json:"vendor"`
	DocsURL           string         `json:"docsUrl"`
	Icon              string         `json:"icon"`
	Image             string         `json:"image"`
	Memory            Memory         `json:"memory"`
	Ports             []Port         `json:"ports"`
	DataTarget        string         `json:"dataTarget"`
	Mounts            []Mount        `json:"mounts"`
	DataOwner         *DataOwner     `json:"dataOwner,omitempty"`
	TTY               bool           `json:"tty"`
	StdinOpen         bool           `json:"stdinOpen"`
	Command           []string       `json:"command,omitempty"`
	SeedFiles         []SeedFile     `json:"seedFiles"`
	Install           string         `json:"install"`
	Source            string         `json:"source,omitempty"`
	StopGraceSeconds  int            `json:"stopGraceSeconds"`
	GracefulStop      *GracefulStop  `json:"gracefulStop,omitempty"`
	Backup            BackupCommands `json:"backup"`
	Capabilities      Capabilities   `json:"capabilities"`
	Compose           map[string]any `json:"compose"`
	Env               []EnvEntry     `json:"env"`
	Console           Console        `json:"console"`
	Players           Players        `json:"players"`
	ConfigFiles       []ConfigFile   `json:"configFiles"`
	Answers           []Answer       `json:"answers"`
	Notes             []string       `json:"notes"`
	FirstStartSeconds int            `json:"firstStartSeconds"`
	Healthcheck       *Healthcheck   `json:"healthcheck,omitempty"`
}

var templateIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]*$`)

type TemplateInvalidError struct {
	TemplateID string
	Detail     string
}

func (e *TemplateInvalidError) Error() string {
	return fmt.Sprintf("The template %q is not valid.", e.TemplateID)
}

// LoadTemplate reads one template by id. The id becomes a path, so its shape
// is checked before it is used as one.
func LoadTemplate(id string) (*Template, error) {
	if !templateIDPattern.MatchString(id) {
		return nil, &TemplateInvalidError{TemplateID: id, Detail: "is not a valid template id"}
	}
	data, err := templateFiles.ReadFile("templates/" + id + ".json")
	if err != nil {
		return nil, &TemplateInvalidError{TemplateID: id, Detail: "the file was not found"}
	}
	template, err := ParseTemplate(data, id)
	if err != nil {
		return nil, err
	}
	return template, nil
}

func ParseTemplate(data []byte, id string) (*Template, error) {
	var template Template
	if err := json.Unmarshal(data, &template); err != nil {
		return nil, &TemplateInvalidError{TemplateID: id, Detail: "the file is not valid JSON: " + err.Error()}
	}
	if err := template.Validate(); err != nil {
		return nil, &TemplateInvalidError{TemplateID: id, Detail: err.Error()}
	}
	return &template, nil
}

// LoadTemplates returns every template sorted by id, so the catalogue is
// stable between calls. A bad template is an error, not a warning: a game that
// half-loads would be offered by the wizard and could not run.
func LoadTemplates() ([]*Template, error) {
	entries, err := templateFiles.ReadDir("templates")
	if err != nil {
		return nil, err
	}
	var out []*Template
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, ".json") {
			continue
		}
		template, err := LoadTemplate(strings.TrimSuffix(name, ".json"))
		if err != nil {
			return nil, err
		}
		out = append(out, template)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, nil
}

func (t *Template) Summary() (Summary, error) {
	consoleMode := t.Console.Mode
	install := t.Install
	if install == "" {
		install = "auto"
	}
	return Summary{
		ID: t.ID, Name: t.Name, Blurb: t.Blurb, Vendor: t.Vendor, DocsURL: t.DocsURL,
		Icon: t.Icon, Image: t.Image, Memory: t.Memory, Ports: t.Ports, Answers: t.Answers,
		ConfigFiles: t.ConfigFiles, Notes: t.Notes, FirstStartSeconds: t.FirstStartSeconds,
		ConsoleMode: consoleMode, Install: install,
	}, nil
}

// Summary is the template as the gallery lists it: no compose, no env, no
// internal reasoning.
type Summary struct {
	ID                string       `json:"id"`
	Name              string       `json:"name"`
	Blurb             string       `json:"blurb"`
	Vendor            string       `json:"vendor"`
	DocsURL           string       `json:"docsUrl"`
	Icon              string       `json:"icon"`
	Image             string       `json:"image"`
	Memory            Memory       `json:"memory"`
	Ports             []Port       `json:"ports"`
	Answers           []Answer     `json:"answers"`
	ConfigFiles       []ConfigFile `json:"configFiles"`
	Notes             []string     `json:"notes"`
	FirstStartSeconds int          `json:"firstStartSeconds"`
	ConsoleMode       string       `json:"consoleMode"`
	Install           string       `json:"install"`
}

var (
	envKeyPattern      = regexp.MustCompile(`^[A-Z][A-Z0-9_]*$`)
	answerKeyPattern   = regexp.MustCompile(`^[a-z][A-Za-z0-9]*$`)
	mountNamePattern   = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*$`)
	containerPath      = regexp.MustCompile(`^/[A-Za-z0-9._/-]+$`)
	commandPlaceholder = regexp.MustCompile(`\{([A-Za-z][A-Za-z0-9]*)\}`)
	hostMountPattern   = regexp.MustCompile(`^/(etc)?/?$`)
	allowedCaps        = map[string]bool{"sys_nice": true, "net_admin": true, "sys_ptrace": true}
)

// Validate refuses what no game may ask for when the template loads, rather
// than when someone tries to start it.
func (t *Template) Validate() error {
	if !templateIDPattern.MatchString(t.ID) {
		return errors.New("id: use lowercase letters, digits and dashes")
	}
	if t.Name == "" || t.Blurb == "" || t.Vendor == "" || t.Icon == "" || t.Image == "" {
		return errors.New("name, blurb, vendor, icon and image are required")
	}
	if !strings.HasPrefix(t.DocsURL, "http") {
		return errors.New("docsUrl must be a URL")
	}
	if strings.HasSuffix(t.Image, ":latest") {
		return errors.New("image: pin a real tag, not :latest")
	}
	if strings.Contains(t.Image, "@sha256:") {
		return errors.New("image: a digest pin cannot be updated; name a tag")
	}
	if t.Memory.MinMb < 1024 || t.Memory.DefaultMb < t.Memory.MinMb {
		return errors.New("memory: minMb must be at least 1024 and defaultMb at least minMb")
	}
	if t.Memory.MinMb-t.Memory.HeapOverheadMb < 1024 {
		return errors.New("memory: minMb must leave 1 GB for the game after heapOverheadMb")
	}
	if !containerPath.MatchString(t.DataTarget) {
		return errors.New("dataTarget: an absolute container path")
	}
	if len(t.Ports) == 0 {
		return errors.New("ports: at least one port")
	}
	portNames, portTargets := map[string]bool{}, map[string]bool{t.DataTarget: true}
	for _, port := range t.Ports {
		if port.Name == "" || port.Label == "" || port.Container < 1 || port.Container > 65535 {
			return fmt.Errorf("ports: %q needs a name, a label and a real port", port.Name)
		}
		if port.Protocol != "tcp" && port.Protocol != "udp" {
			return fmt.Errorf("ports: %q must be tcp or udp", port.Name)
		}
		if portNames[port.Name] {
			return fmt.Errorf("ports: two ports are called %q", port.Name)
		}
		target := fmt.Sprintf("%d/%s", port.Container, port.Protocol)
		if portTargets[target] {
			return fmt.Errorf("ports: %s is published twice", target)
		}
		portNames[port.Name] = true
		portTargets[target] = true
	}
	mountNames, mountTargets := map[string]bool{}, map[string]bool{t.DataTarget: true}
	for _, mount := range t.Mounts {
		if !mountNamePattern.MatchString(mount.Name) || !containerPath.MatchString(mount.Target) {
			return fmt.Errorf("mounts: %q is not a usable folder", mount.Name)
		}
		if mountNames[mount.Name] || mountTargets[mount.Target] {
			return fmt.Errorf("mounts: %q is mounted twice", mount.Name)
		}
		mountNames[mount.Name] = true
		mountTargets[mount.Target] = true
	}
	if len(t.Capabilities.CapAdd) > 0 {
		if t.Capabilities.Reason == "" {
			return errors.New("capabilities: an extra capability needs a reason")
		}
		for _, capability := range t.Capabilities.CapAdd {
			if !allowedCaps[capability] {
				return fmt.Errorf("capabilities: %q is not on the allow-list", capability)
			}
		}
	}
	answerKeys := map[string]bool{}
	for _, answer := range t.Answers {
		if !answerKeyPattern.MatchString(answer.Key) {
			return fmt.Errorf("answers: %q is not an answer key", answer.Key)
		}
		if answerKeys[answer.Key] {
			return fmt.Errorf("answers: two answers are called %q", answer.Key)
		}
		answerKeys[answer.Key] = true
		if answer.Type == "text" {
			if answer.MinLength != nil && answer.MaxLength != nil && *answer.MinLength > *answer.MaxLength {
				return fmt.Errorf("answers: %q has minLength larger than maxLength", answer.Key)
			}
		}
	}
	for _, word := range t.Command {
		for _, match := range commandPlaceholder.FindAllStringSubmatch(word, -1) {
			if !answerKeys[match[1]] {
				return fmt.Errorf("command: no answer is called %s", match[1])
			}
		}
	}
	if t.Players.Method == "log" && t.Players.CountRegex == "" &&
		(t.Players.JoinRegex == "" || t.Players.LeaveRegex == "") {
		return errors.New("players: log players need a count line, or both a join and a leave line")
	}
	if problem := forbiddenAccess(t.Compose); problem != "" {
		return errors.New("compose: " + problem)
	}
	if t.Console.Port != 0 {
		for _, port := range t.Ports {
			if port.Container == t.Console.Port && !port.Loopback {
				return fmt.Errorf("ports: %q is the console port and is only ever bound to loopback", port.Name)
			}
		}
	}
	if t.Console.Mode == "rcon" && t.Console.Transport == "socket" {
		if t.Console.Port == 0 || t.Console.PasswordEnv == "" {
			return errors.New("console: a socket console names its port and password variable")
		}
	}
	if t.Console.Mode == "rcon" && t.Console.Transport == "exec" {
		if len(t.Console.Exec) == 0 {
			return errors.New("console: an exec console names the command that sends input")
		}
	}
	for _, entry := range t.Env {
		if !envKeyPattern.MatchString(entry.Key) {
			return fmt.Errorf("env: %q is not an environment name", entry.Key)
		}
		if strings.HasPrefix(entry.From, "answer:") {
			key := strings.TrimPrefix(entry.From, "answer:")
			if !answerKeys[key] {
				return fmt.Errorf("env: no answer is called %s", key)
			}
		}
		if entry.From == "" && entry.Value == nil && entry.Generate == "" {
			return fmt.Errorf("env: %q needs a value, a source or a generator", entry.Key)
		}
	}
	if t.Console.Mode != "stdin" && t.Console.Mode != "rcon" && t.Console.Mode != "log" {
		return errors.New("console: mode must be stdin, rcon or log")
	}
	if t.StopGraceSeconds < 1 || t.StopGraceSeconds > 600 {
		return errors.New("stopGraceSeconds must be between 1 and 600")
	}
	return nil
}

// forbiddenAccess refuses the host itself, or a way to reach it.
func forbiddenAccess(compose map[string]any) string {
	services, _ := compose["services"].(map[string]any)
	for name, raw := range services {
		service, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		if truthy(service["privileged"]) {
			return "service " + name + " asks for privileged access"
		}
		for _, key := range []string{"network_mode", "pid", "ipc"} {
			if text, ok := service[key].(string); ok && text == "host" {
				return "service " + name + " asks for the host's " + key
			}
		}
		volumes, _ := service["volumes"].([]any)
		for _, raw := range volumes {
			volume, _ := raw.(string)
			for _, part := range strings.Split(volume, ":") {
				if part == "/var/run/docker.sock" || hostMountPattern.MatchString(part) {
					return "service " + name + " mounts part of the host system"
				}
			}
		}
	}
	return ""
}

func truthy(value any) bool {
	switch typed := value.(type) {
	case bool:
		return typed
	case string:
		return typed == "true"
	}
	return false
}
