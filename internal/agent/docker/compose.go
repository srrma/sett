package docker

import (
	"bytes"
	"context"
	"errors"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"
)

type ComposeSpec struct {
	StackName   string
	StackDir    string
	ComposeFile string
	EnvFile     string
	Timeout     time.Duration
	OnOutput    func(line string)
}

type ComposeResult struct {
	OK       bool
	ExitCode *int
	Output   string
	TimedOut bool
	Error    string
}

// ComposeArgs: the one place that assembles the compose command. It is always
// an argument array with an explicit project name, file and directory, so the
// working directory a user happened to be in can never decide what gets
// started.
func ComposeArgs(spec ComposeSpec, verb []string) []string {
	args := []string{
		"compose",
		"-p", spec.StackName,
		"-f", spec.ComposeFile,
		"--project-directory", spec.StackDir,
	}
	if spec.EnvFile != "" {
		args = append(args, "--env-file", spec.EnvFile)
	}
	return append(args, verb...)
}

type ComposeRunner struct {
	Binary string
}

func NewComposeRunner(binary string) *ComposeRunner {
	if binary == "" {
		binary = "docker"
	}
	return &ComposeRunner{Binary: binary}
}

func (r *ComposeRunner) Run(ctx context.Context, spec ComposeSpec, verb []string, timeout time.Duration) ComposeResult {
	if timeout == 0 {
		timeout = spec.Timeout
	}
	if timeout == 0 {
		timeout = 60 * time.Second
	}
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	cmd := exec.CommandContext(runCtx, r.Binary, ComposeArgs(spec, verb)...)
	cmd.Dir = spec.StackDir

	var mu sync.Mutex
	var partial []byte
	var lines []string
	collect := func(chunk []byte) {
		mu.Lock()
		defer mu.Unlock()
		partial = append(partial, chunk...)
		for {
			newline := bytes.IndexByte(partial, '\n')
			if newline < 0 {
				break
			}
			line := strings.TrimSuffix(string(partial[:newline]), "\r")
			lines = append(lines, line)
			if spec.OnOutput != nil {
				spec.OnOutput(line)
			}
			partial = partial[newline+1:]
		}
	}

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return ComposeResult{Error: err.Error()}
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return ComposeResult{Error: err.Error()}
	}
	if err := cmd.Start(); err != nil {
		return ComposeResult{Error: "The compose command could not be started: " + err.Error()}
	}
	var readers sync.WaitGroup
	readers.Add(2)
	go readInto(stdout, collect, &readers)
	go readInto(stderr, collect, &readers)
	waitErr := cmd.Wait()
	readers.Wait()

	mu.Lock()
	if len(partial) > 0 {
		line := strings.TrimSuffix(string(partial), "\r")
		lines = append(lines, line)
		if spec.OnOutput != nil {
			spec.OnOutput(line)
		}
		partial = nil
	}
	output := strings.Join(lines, "\n")
	mu.Unlock()

	code := cmd.ProcessState.ExitCode()
	result := ComposeResult{Output: output, ExitCode: &code}
	if runCtx.Err() == context.DeadlineExceeded {
		result.TimedOut = true
		result.Error = "The compose command took too long and was stopped."
		return result
	}
	if waitErr == nil && code == 0 {
		result.OK = true
		return result
	}
	var exitErr *exec.ExitError
	if errors.As(waitErr, &exitErr) {
		result.Error = "The compose command exited with code " + strconv.Itoa(code) + "."
	} else if waitErr != nil {
		result.Error = "The compose command could not be started: " + waitErr.Error()
	} else {
		result.Error = "The compose command exited with code " + strconv.Itoa(code) + "."
	}
	return result
}

// Validate runs `docker compose config -q` in the stack directory before a
// temp file is renamed over the real one.
func (r *ComposeRunner) Validate(ctx context.Context, spec ComposeSpec) ComposeResult {
	spec.OnOutput = nil
	return r.Run(ctx, spec, []string{"config", "-q"}, 15*time.Second)
}

func readInto(reader interface{ Read([]byte) (int, error) }, collect func([]byte), group *sync.WaitGroup) {
	defer group.Done()
	buf := make([]byte, 32*1024)
	for {
		n, err := reader.Read(buf)
		if n > 0 {
			collect(buf[:n])
		}
		if err != nil {
			return
		}
	}
}
