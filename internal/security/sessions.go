package security

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"time"

	"github.com/srrma/hearth/internal/ids"
	"github.com/srrma/hearth/internal/wire"
)

const (
	SessionCookie = "hearth_sid"
	CSRFCookie    = "hearth_csrf"
	SessionTTL    = 30 * 24 * time.Hour
)

type SessionUser struct {
	ID    string
	Email string
	Name  string
	Role  wire.Role
}

type CreatedSession struct {
	Token     string
	CSRF      string
	ExpiresAt int64
}

// HashToken means only the hash is stored, so a database leak is not a set of
// live sessions.
func HashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func CreateSession(db *sql.DB, userID string, ip, userAgent string, now int64) (CreatedSession, error) {
	token := ids.RandomToken()
	expiresAt := now + SessionTTL.Milliseconds()
	_, err := db.Exec(
		`INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, ip, user_agent)
		 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		ids.NewID(), userID, HashToken(token), expiresAt, now,
		nullString(ip), nullString(userAgent),
	)
	if err != nil {
		return CreatedSession{}, err
	}
	return CreatedSession{Token: token, CSRF: ids.RandomToken16(), ExpiresAt: expiresAt}, nil
}

func ResolveSession(db *sql.DB, token string, now int64) (*SessionUser, error) {
	var (
		sessionID string
		expiresAt int64
		user      SessionUser
		disabled  int
	)
	err := db.QueryRow(
		`SELECT s.id, s.expires_at, u.id, u.email, u.name, u.role, u.disabled
		 FROM sessions s JOIN users u ON u.id = s.user_id
		 WHERE s.token_hash = ?`, HashToken(token),
	).Scan(&sessionID, &expiresAt, &user.ID, &user.Email, &user.Name, &user.Role, &disabled)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if expiresAt <= now || disabled == 1 {
		_, _ = db.Exec(`DELETE FROM sessions WHERE id = ?`, sessionID)
		return nil, nil
	}
	return &user, nil
}

func DestroySession(db *sql.DB, token string) error {
	_, err := db.Exec(`DELETE FROM sessions WHERE token_hash = ?`, HashToken(token))
	return err
}

// Executor is the one method the retention sweep needs, so both *sql.DB and a
// caller's own database interface can satisfy it.
type Executor interface {
	Exec(query string, args ...any) (sql.Result, error)
}

// DeleteExpiredSessions is the sweep the retention job runs, so expired rows
// never accumulate.
func DeleteExpiredSessions(db Executor, now int64) (int64, error) {
	result, err := db.Exec(`DELETE FROM sessions WHERE expires_at < ?`, now)
	if err != nil {
		return 0, err
	}
	return result.RowsAffected()
}

func nullString(value string) any {
	if value == "" {
		return nil
	}
	return value
}
