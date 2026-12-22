package core

import (
	"database/sql"
	"path/filepath"
	"testing"

	"github.com/srrma/sett/internal/db"
)

// testDB opens a migrated throwaway database for service tests.
func testDB(t *testing.T) *sql.DB {
	t.Helper()
	conn, err := db.Open(filepath.Join(t.TempDir(), "sett.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	return conn
}
