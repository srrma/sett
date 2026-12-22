package core

import "database/sql"

// DB is what a service needs from the database: *sql.DB and *sql.Tx both
// satisfy it, so a service can run inside one transaction without knowing it.
type DB interface {
	Exec(query string, args ...any) (sql.Result, error)
	Query(query string, args ...any) (*sql.Rows, error)
	QueryRow(query string, args ...any) *sql.Row
}

type beginner interface{ Begin() (*sql.Tx, error) }

// withTx runs fn in one transaction when the handle supports it, and inline
// otherwise. SQLite has a single writer, so the fallback is still serialized.
func withTx(db DB, fn func(tx DB) error) error {
	starter, ok := db.(beginner)
	if !ok {
		return fn(db)
	}
	tx, err := starter.Begin()
	if err != nil {
		return err
	}
	if err := fn(tx); err != nil {
		_ = tx.Rollback()
		return err
	}
	return tx.Commit()
}
