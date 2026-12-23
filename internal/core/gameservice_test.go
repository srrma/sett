package core

import (
	"context"
	"testing"
	"time"

	"github.com/srrma/sett/internal/gametemplates"
)

// The database has one connection. List must not run a second query while its
// own rows cursor is open, or it waits for itself for ever: this test hung
// before the rows were read first.
func TestGameListDoesNotDeadlock(t *testing.T) {
	db := testDB(t)
	templates, err := gametemplates.LoadTemplates()
	if err != nil {
		t.Fatal(err)
	}
	service := NewGameService(db, make([]byte, 32), templates, nil, t.TempDir(), t.TempDir(), nil,
		LocalHostID, NewEventBus(nil), 0)

	if _, err := db.Exec(
		`INSERT INTO hosts (id, name, kind, status, labels, maintenance, created_at)
		 VALUES ('local', 'local', 'local', 'online', '{}', 0, 1)`,
	); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(
		`INSERT INTO stacks (id, host_id, name, path, compose_file, source, managed, created_at, updated_at)
		 VALUES ('s1', 'local', 'world', '/tmp/world', 'compose.yaml', 'sett', 1, 1, 1)`,
	); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(
		`INSERT INTO apps (id, host_id, stack_id, name, image, state, updated_at)
		 VALUES ('a1', 'local', 's1', 'hearth-world', 'busybox:1.36', 'running', 1)`,
	); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(
		`INSERT INTO games (id, host_id, stack_id, template_id, display_name, console_mode,
		 data_target, settings, created_at)
		 VALUES ('g1', 'local', 's1', 'minecraft-paper', 'My server', 'rcon', '/data', '{}', 1)`,
	); err != nil {
		t.Fatal(err)
	}

	done := make(chan error, 1)
	go func() {
		_, err := service.List(context.Background())
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("List deadlocked on its own rows")
	}
}
