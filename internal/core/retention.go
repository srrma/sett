package core

import (
	"context"
	"time"

	"github.com/srrma/hearth/internal/security"
)

type RetentionOptions struct {
	RawMs        int64
	BatchSize    int
	Now          int64
	AuditMaxRows int
}

type RetentionResult struct {
	SamplesDeleted       int64
	SessionsDeleted      int64
	AuditDeleted         int64
	MonitorEventsDeleted int64
}

const (
	// The audit log keeps a year, and never more than this many rows: past it,
	// the oldest go.
	AuditRetention = 365 * 24 * 60 * 60 * 1000
	AuditMaxRows   = 200_000
)

// deleteInBatches pauses between batches, so a slow disk never blocks the
// server for long: the UI keeps answering while old history goes away.
func deleteInBatches(ctx context.Context, db DB, statement string, args []any, batchSize int) (int64, error) {
	var deleted int64
	for {
		result, err := db.Exec(statement, args...)
		if err != nil {
			return deleted, err
		}
		changes, err := result.RowsAffected()
		if err != nil {
			return deleted, err
		}
		deleted += changes
		if changes < int64(batchSize) {
			return deleted, nil
		}
		select {
		case <-ctx.Done():
			return deleted, ctx.Err()
		case <-time.After(10 * time.Millisecond):
		}
	}
}

func RunRetention(ctx context.Context, db DB, options RetentionOptions) (RetentionResult, error) {
	now := options.Now
	if now == 0 {
		now = defaultNowMs()
	}
	batchSize := options.BatchSize
	if batchSize == 0 {
		batchSize = 5000
	}
	var result RetentionResult
	var err error
	result.SamplesDeleted, err = deleteInBatches(ctx, db,
		`DELETE FROM metric_samples WHERE rowid IN (SELECT rowid FROM metric_samples WHERE ts < ? LIMIT ?)`,
		[]any{now - options.RawMs, batchSize}, batchSize)
	if err != nil {
		return result, err
	}

	// The audit log has no foreign key to prune by, so it is bounded by age
	// and by size: a console left open writes a row per command.
	result.AuditDeleted, err = deleteInBatches(ctx, db,
		`DELETE FROM audit_log WHERE rowid IN (SELECT rowid FROM audit_log WHERE ts < ? LIMIT ?)`,
		[]any{now - AuditRetention, batchSize}, batchSize)
	if err != nil {
		return result, err
	}
	maxRows := options.AuditMaxRows
	if maxRows == 0 {
		maxRows = AuditMaxRows
	}
	var rows int
	if err := db.QueryRow(`SELECT COUNT(*) FROM audit_log`).Scan(&rows); err != nil {
		return result, err
	}
	for rows > maxRows {
		excess := min(rows-maxRows, batchSize)
		deleteResult, err := db.Exec(
			`DELETE FROM audit_log WHERE rowid IN (SELECT rowid FROM audit_log ORDER BY ts ASC, rowid ASC LIMIT ?)`, excess)
		if err != nil {
			return result, err
		}
		changes, _ := deleteResult.RowsAffected()
		result.AuditDeleted += changes
		if changes == 0 {
			break
		}
		rows -= int(changes)
		select {
		case <-ctx.Done():
			return result, ctx.Err()
		case <-time.After(10 * time.Millisecond):
		}
	}

	result.SessionsDeleted, err = security.DeleteExpiredSessions(db, now)
	if err != nil {
		return result, err
	}
	// Latency history for monitors is useful for a month, not for ever.
	result.MonitorEventsDeleted, err = deleteInBatches(ctx, db,
		`DELETE FROM monitor_events WHERE rowid IN (SELECT rowid FROM monitor_events WHERE ts < ? LIMIT ?)`,
		[]any{now - 30*24*60*60*1000, batchSize}, batchSize)
	return result, err
}

// VacuumIfDue is weekly, and cheap because the database is in incremental
// auto-vacuum mode.
func VacuumIfDue(db DB, lastVacuumMs *int64, now int64) bool {
	interval := int64(7 * 24 * 60 * 60 * 1000)
	if lastVacuumMs != nil && now-*lastVacuumMs < interval {
		return false
	}
	_, err := db.Exec(`PRAGMA incremental_vacuum`)
	return err == nil
}
