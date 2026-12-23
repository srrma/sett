package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/srrma/sett/internal/agent/rpc"
)

type frameCapture struct {
	mu     sync.Mutex
	frames []map[string]any
}

func (c *frameCapture) send(text string) {
	var frame map[string]any
	_ = json.Unmarshal([]byte(text), &frame)
	c.mu.Lock()
	c.frames = append(c.frames, frame)
	c.mu.Unlock()
}

func (c *frameCapture) wait(t *testing.T, count int) []map[string]any {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		c.mu.Lock()
		if len(c.frames) >= count {
			frames := append([]map[string]any(nil), c.frames...)
			c.mu.Unlock()
			return frames
		}
		c.mu.Unlock()
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("only %d frames arrived", len(c.frames))
	return nil
}

func TestRuntimeFileScope(t *testing.T) {
	base := t.TempDir()
	stacks := filepath.Join(base, "stacks")
	data := filepath.Join(stacks, "world", "data")
	if err := os.MkdirAll(data, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(data, "a.txt"), []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(base, "secret.txt"), []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	runtime := NewRuntime(RuntimeOptions{
		StacksDir:    stacks,
		DataDir:      filepath.Join(base, "state"),
		StackForGame: func(gameID string) (string, bool) { return "world", gameID == "g1" },
	})
	frames := &frameCapture{}
	dispatcher := rpc.NewDispatcher(rpc.DispatcherOptions{Handlers: runtime.Handlers(), SendText: frames.send})
	defer dispatcher.Close()

	dispatcher.HandleText([]byte(`{"jsonrpc":"2.0","id":1,"method":"fs.read","params":{"scope":{"kind":"game","gameId":"g1"},"path":"a.txt"}}`))
	first := frames.wait(t, 1)[0]
	result, _ := first["result"].(map[string]any)
	if result["content"] != "hello" {
		t.Fatalf("read = %+v", first)
	}

	dispatcher.HandleText([]byte(`{"jsonrpc":"2.0","id":2,"method":"fs.read","params":{"scope":{"kind":"game","gameId":"g1"},"path":"../secret.txt"}}`))
	second := frames.wait(t, 2)[1]
	errBody, _ := second["error"].(map[string]any)
	if errBody["code"].(float64) != float64(rpc.Forbidden) {
		t.Fatalf("escape = %+v", second)
	}
	if message, _ := errBody["message"].(string); message == "" || contains(message, base) {
		t.Fatalf("the message names a host path: %q", message)
	}

	dispatcher.HandleText([]byte(`{"jsonrpc":"2.0","id":3,"method":"fs.list","params":{"scope":{"kind":"game","gameId":"nope"},"path":""}}`))
	third := frames.wait(t, 3)[2]
	errBody, _ = third["error"].(map[string]any)
	if errBody["code"].(float64) != float64(rpc.Forbidden) {
		t.Fatalf("unknown game = %+v", third)
	}
}

func TestRuntimeWriteAndBackup(t *testing.T) {
	base := t.TempDir()
	stacks := filepath.Join(base, "stacks")
	data := filepath.Join(stacks, "world", "data")
	if err := os.MkdirAll(data, 0o755); err != nil {
		t.Fatal(err)
	}
	runtime := NewRuntime(RuntimeOptions{
		StacksDir:    stacks,
		DataDir:      filepath.Join(base, "state"),
		StackForGame: func(string) (string, bool) { return "world", true },
	})
	frames := &frameCapture{}
	dispatcher := rpc.NewDispatcher(rpc.DispatcherOptions{Handlers: runtime.Handlers(), SendText: frames.send})
	defer dispatcher.Close()

	send := func(id int, params string) {
		dispatcher.HandleText([]byte(`{"jsonrpc":"2.0","id":` + itoa(id) + `,"method":"fs.write","params":` + params + `}`))
	}
	send(1, `{"scope":{"kind":"game","gameId":"g1"},"path":"config.txt","content":"one","createBackup":true}`)
	frames.wait(t, 1)
	send(2, `{"scope":{"kind":"game","gameId":"g1"},"path":"config.txt","content":"two","createBackup":true}`)
	second := frames.wait(t, 2)[1]
	result, _ := second["result"].(map[string]any)
	if result["backupPath"] != "config.txt.bak.1" {
		t.Fatalf("write = %+v", second)
	}
	content, err := os.ReadFile(filepath.Join(data, "config.txt"))
	if err != nil || string(content) != "two" {
		t.Fatalf("content = %q %v", content, err)
	}
}

func TestRuntimeConfigWriteKeepsOtherLines(t *testing.T) {
	base := t.TempDir()
	stacks := filepath.Join(base, "stacks")
	data := filepath.Join(stacks, "world", "data")
	if err := os.MkdirAll(data, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(data, "server.properties"), []byte("# a comment\nmax-players=20\nmotd=hi\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runtime := NewRuntime(RuntimeOptions{
		StacksDir:    stacks,
		DataDir:      filepath.Join(base, "state"),
		StackForGame: func(string) (string, bool) { return "world", true },
	})
	frames := &frameCapture{}
	dispatcher := rpc.NewDispatcher(rpc.DispatcherOptions{Handlers: runtime.Handlers(), SendText: frames.send})
	defer dispatcher.Close()
	dispatcher.HandleText([]byte(`{"jsonrpc":"2.0","id":1,"method":"game.config.write","params":{"scope":{"kind":"game","gameId":"g1"},"path":"server.properties","format":"properties","values":{"max-players":"5","new-key":"yes"}}}`))
	frames.wait(t, 1)
	content, _ := os.ReadFile(filepath.Join(data, "server.properties"))
	if string(content) != "# a comment\nmax-players=5\nmotd=hi\nnew-key=yes\n" {
		t.Fatalf("content = %q", content)
	}
}

func contains(haystack, needle string) bool {
	for i := 0; i+len(needle) <= len(haystack); i++ {
		if haystack[i:i+len(needle)] == needle {
			return true
		}
	}
	return false
}

func itoa(value int) string {
	if value == 0 {
		return "0"
	}
	digits := ""
	for value > 0 {
		digits = string(rune('0'+value%10)) + digits
		value /= 10
	}
	return digits
}

// The owner of a file decides whether a write may use the container path.
func TestFileOwnerIsTheCurrentUser(t *testing.T) {
	file, err := os.CreateTemp(t.TempDir(), "owned")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		t.Fatal(err)
	}
	if got := fileOwner(info); got != uint32(os.Getuid()) {
		t.Fatalf("fileOwner = %d, want %d", got, os.Getuid())
	}
	if got, want := containerOwner(info), fmt.Sprintf("%d:%d", os.Getuid(), os.Getgid()); got != want {
		t.Fatalf("containerOwner = %q, want %q", got, want)
	}
}

// The compose RPC runs where the stack lives, and only inside the stacks root.
func TestStackCompose(t *testing.T) {
	if _, err := exec.LookPath("docker"); err != nil {
		t.Skip("docker CLI not installed")
	}
	stacksDir := t.TempDir()
	runtime := NewRuntime(RuntimeOptions{StacksDir: stacksDir, DataDir: t.TempDir()})
	handler := runtime.Handlers()["stack.compose"]
	if handler == nil {
		t.Fatal("no stack.compose handler")
	}
	call := func(stackDir string) (any, error) {
		params, _ := json.Marshal(map[string]any{
			"stackName": "check", "stackDir": stackDir, "composeFile": "compose.yaml",
			"args": []string{"version"}, "timeoutMs": 20_000,
		})
		return handler(params, &rpc.Context{Ctx: context.Background()})
	}

	answer, err := call(stacksDir)
	if err != nil {
		t.Fatal(err)
	}
	fields := answer.(map[string]any)
	if fields["ok"] != true || !strings.Contains(fmt.Sprint(fields["output"]), "Compose") {
		t.Fatalf("compose answer = %+v", fields)
	}

	if _, err := call("/tmp"); err == nil {
		t.Fatal("a folder outside the stacks root was accepted")
	}
}
