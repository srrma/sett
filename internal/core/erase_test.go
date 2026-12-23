package core

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/srrma/sett/internal/gametemplates"
	"github.com/srrma/sett/internal/wire"
)

// Erasing is the one destructive choice, so it is tested where it can go
// wrong: it must remove a folder Sett made and refuse one it did not.
func TestStackEraseOnlyOwnedFolders(t *testing.T) {
	db := testDB(t)
	events := NewEventBus(nil)
	stacksDir := t.TempDir()
	service := NewStackService(db, nil, LocalHostID, stacksDir, nil, NewJobService(events), events, nil)
	if _, err := db.Exec(
		`INSERT INTO hosts (id, name, kind, status, labels, maintenance, created_at)
		 VALUES ('local', 'local', 'local', 'online', '{}', 0, 1)`,
	); err != nil {
		t.Fatal(err)
	}

	owned := filepath.Join(stacksDir, "world")
	if err := os.MkdirAll(filepath.Join(owned, "data"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(owned, "data", "level.dat"), []byte("world"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(
		`INSERT INTO stacks (id, host_id, name, path, compose_file, source, managed, created_at, updated_at)
		 VALUES ('s1', 'local', 'world', ?, 'compose.yaml', 'sett', 1, 1, 1)`, owned,
	); err != nil {
		t.Fatal(err)
	}
	if err := service.Remove(context.Background(), "s1", false, true, StackMeta{}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(owned); !os.IsNotExist(err) {
		t.Fatal("the owned stack folder was not erased")
	}

	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "user-file"), []byte("keep"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(
		`INSERT INTO stacks (id, host_id, name, path, compose_file, source, managed, created_at, updated_at)
		 VALUES ('s2', 'local', 'imported', ?, 'compose.yaml', 'imported', 0, 1, 1)`, outside,
	); err != nil {
		t.Fatal(err)
	}
	if err := service.Remove(context.Background(), "s2", false, true, StackMeta{}); err == nil {
		t.Fatal("an imported stack outside the root was erased")
	}
	if _, err := os.Stat(filepath.Join(outside, "user-file")); err != nil {
		t.Fatal("the outside folder was touched")
	}
}

// The erase toggle on a game removes the world and its backups for good,
// instead of moving the world aside.
func TestGameEraseData(t *testing.T) {
	db := testDB(t)
	templates, err := gametemplates.LoadTemplates()
	if err != nil {
		t.Fatal(err)
	}
	stacksDir := t.TempDir()
	dataDir := t.TempDir()
	events := NewEventBus(nil)
	jobs := NewJobService(events)
	stackService := NewStackService(db, nil, LocalHostID, stacksDir, nil, jobs, events, nil)
	games := NewGameService(db, make([]byte, 32), templates, stackService, stacksDir, dataDir,
		nil, LocalHostID, events, 0)

	if _, err := db.Exec(
		`INSERT INTO hosts (id, name, kind, status, labels, maintenance, created_at)
		 VALUES ('local', 'local', 'local', 'online', '{}', 0, 1)`,
	); err != nil {
		t.Fatal(err)
	}
	stackPath := filepath.Join(stacksDir, "world")
	world := filepath.Join(stackPath, "data")
	if err := os.MkdirAll(world, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(world, "level.dat"), []byte("world"), 0o644); err != nil {
		t.Fatal(err)
	}
	backupDir := filepath.Join(dataDir, "backups", "g1")
	if err := os.MkdirAll(backupDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(backupDir, "1.tar.zst"), []byte("archive"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(
		`INSERT INTO stacks (id, host_id, name, path, compose_file, source, managed, created_at, updated_at)
		 VALUES ('s1', 'local', 'world', ?, 'compose.yaml', 'sett', 1, 1, 1)`, stackPath,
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

	if err := games.Remove(context.Background(), "g1", wire.DeleteGameRequest{
		Confirm: true, ConfirmText: "My server", DeleteData: true, EraseData: true,
	}, GameMeta{}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(world); !os.IsNotExist(err) {
		t.Fatal("the world was not erased")
	}
	if _, err := os.Stat(backupDir); !os.IsNotExist(err) {
		t.Fatal("the backups were not erased")
	}
}
