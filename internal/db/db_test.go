package db

import (
	"path/filepath"
	"testing"
)

func TestOpenMigratesOnce(t *testing.T) {
	path := filepath.Join(t.TempDir(), "hearth.db")
	conn, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	var count int
	if err := conn.QueryRow(`SELECT count(*) FROM migrations_done`).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count == 0 {
		t.Fatal("no migrations were applied")
	}
	if _, err := conn.Exec(`INSERT INTO settings (key, value) VALUES ('k', 'v')`); err != nil {
		t.Fatal(err)
	}
	conn.Close()

	again, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer again.Close()
	var applied int
	if err := again.QueryRow(`SELECT count(*) FROM migrations_done`).Scan(&applied); err != nil {
		t.Fatal(err)
	}
	if applied != count {
		t.Fatalf("migrations ran twice: %d then %d", count, applied)
	}
	var value string
	if err := again.QueryRow(`SELECT value FROM settings WHERE key = 'k'`).Scan(&value); err != nil || value != "v" {
		t.Fatalf("data did not survive reopen: %q %v", value, err)
	}
}
