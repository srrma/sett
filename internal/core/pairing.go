package core

import (
	"database/sql"
	"regexp"
	"strings"
	"time"

	"github.com/srrma/hearth/internal/ids"
	"github.com/srrma/hearth/internal/security"
)

const PairingTTL = 15 * time.Minute

type PairingTokenRow struct {
	TokenHash string
	Name      *string
	ExpiresAt int64
	CreatedAt int64
	CreatedBy *string
}

func CreatePairingToken(db DB, name *string, ttlSeconds int, createdBy *string, now int64) (string, int64, *string, error) {
	if _, err := db.Exec(`DELETE FROM pairing_tokens WHERE expires_at < ?`, now); err != nil {
		return "", 0, nil, err
	}
	if ttlSeconds <= 0 {
		ttlSeconds = int(PairingTTL / time.Second)
	}
	// 18 bytes: short enough to paste, long enough never to guess.
	token := ids.RandomTokenN(18)
	expiresAt := now + int64(ttlSeconds)*1000
	var trimmed *string
	if name != nil {
		if value := strings.TrimSpace(*name); value != "" {
			trimmed = &value
		}
	}
	if _, err := db.Exec(
		`INSERT INTO pairing_tokens (token_hash, name, expires_at, created_at, created_by)
		 VALUES (?, ?, ?, ?, ?)`,
		security.HashToken(token), anyPtr(trimmed), expiresAt, now, anyPtr(createdBy),
	); err != nil {
		return "", 0, nil, err
	}
	return token, expiresAt, trimmed, nil
}

func FindPairingToken(db DB, token string, now int64) (*PairingTokenRow, error) {
	var (
		row             PairingTokenRow
		name, createdBy sql.NullString
	)
	err := db.QueryRow(
		`SELECT token_hash, name, expires_at, created_at, created_by
		 FROM pairing_tokens WHERE token_hash = ?`, security.HashToken(token),
	).Scan(&row.TokenHash, &name, &row.ExpiresAt, &row.CreatedAt, &createdBy)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	row.Name = strPtr(name)
	row.CreatedBy = strPtr(createdBy)
	if row.ExpiresAt <= now {
		_, _ = db.Exec(`DELETE FROM pairing_tokens WHERE token_hash = ?`, row.TokenHash)
		return nil, nil
	}
	return &row, nil
}

// FindPairingTokenByHash re-reads a token by its stored hash, so the agent
// handshake can re-check it right before consuming it.
func FindPairingTokenByHash(db DB, tokenHash string, now int64) (*PairingTokenRow, error) {
	var (
		row             PairingTokenRow
		name, createdBy sql.NullString
	)
	err := db.QueryRow(
		`SELECT token_hash, name, expires_at, created_at, created_by
		 FROM pairing_tokens WHERE token_hash = ?`, tokenHash,
	).Scan(&row.TokenHash, &name, &row.ExpiresAt, &row.CreatedAt, &createdBy)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	row.Name = strPtr(name)
	row.CreatedBy = strPtr(createdBy)
	if row.ExpiresAt <= now {
		_, _ = db.Exec(`DELETE FROM pairing_tokens WHERE token_hash = ?`, row.TokenHash)
		return nil, nil
	}
	return &row, nil
}

// ConsumePairingToken is single use, made certain: false when the token was
// already gone (used, or expired and cleaned up).
func ConsumePairingToken(db DB, tokenHash string) (bool, error) {
	result, err := db.Exec(`DELETE FROM pairing_tokens WHERE token_hash = ?`, tokenHash)
	if err != nil {
		return false, err
	}
	affected, err := result.RowsAffected()
	return affected > 0, err
}

func BuildInstallCommand(origin, token, hubKey string) string {
	origin = strings.TrimRight(origin, "/")
	return "curl -fsSL " + origin + "/install-agent.sh | sudo bash -s --" +
		" --hub " + origin +
		" --token " + token +
		" --key " + hubKey
}

var originHostPattern = regexp.MustCompile(`^[A-Za-z0-9.\-:\[\]]+$`)

// SafeOrigin accepts only characters that can belong in a URL authority; a
// Host header is untrusted.
func SafeOrigin(protocol, hostHeader, fallback string) string {
	host := strings.TrimSpace(hostHeader)
	if !originHostPattern.MatchString(host) || len(host) > 255 {
		return fallback
	}
	return protocol + "://" + host
}
