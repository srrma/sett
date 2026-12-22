// Package security holds the primitives every other package trusts: password
// hashing, session tokens, secret encryption, rate limits and the hub's key.
package security

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"fmt"

	"strings"

	"golang.org/x/crypto/argon2"
)

// Argon2id at the OWASP baseline: 19 MiB, 2 passes, one lane.
const (
	argonMemory  = 19456
	argonTime    = 2
	argonThreads = 1
	argonKeyLen  = 32
	argonSaltLen = 16

	MinPasswordLength = 10
	MaxPasswordLength = 200
)

type WeakPasswordError struct{ Message string }

func (e WeakPasswordError) Error() string { return e.Message }

// AssertPasswordAcceptable enforces length only: composition requirements
// make passwords worse, so there are none.
func AssertPasswordAcceptable(password string) error {
	if len(password) < MinPasswordLength {
		return WeakPasswordError{fmt.Sprintf("Use at least %d characters for the password.", MinPasswordLength)}
	}
	if len(password) > MaxPasswordLength {
		return WeakPasswordError{fmt.Sprintf("Use at most %d characters for the password.", MaxPasswordLength)}
	}
	return nil
}

// HashPassword returns the standard PHC string, the same shape
// @node-rs/argon2 wrote, so hashes from the old build keep verifying.
func HashPassword(password string) (string, error) {
	salt := make([]byte, argonSaltLen)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	sum := argon2.IDKey([]byte(password), salt, argonTime, argonMemory, argonThreads, argonKeyLen)
	return fmt.Sprintf(
		"$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s",
		argon2.Version, argonMemory, argonTime, argonThreads,
		base64.RawStdEncoding.EncodeToString(salt),
		base64.RawStdEncoding.EncodeToString(sum),
	), nil
}

// VerifyPassword answers false for a malformed stored hash rather than
// throwing at the caller.
func VerifyPassword(stored, password string) bool {
	parts := strings.Split(stored, "$")
	// ["", "argon2id", "v=19", "m=...,t=...,p=...", salt, hash]
	if len(parts) != 6 || parts[1] != "argon2id" {
		return false
	}
	var version int
	if _, err := fmt.Sscanf(parts[2], "v=%d", &version); err != nil || version != argon2.Version {
		return false
	}
	var memory, timeCost uint32
	var threads uint8
	if _, err := fmt.Sscanf(parts[3], "m=%d,t=%d,p=%d", &memory, &timeCost, &threads); err != nil {
		return false
	}
	if memory == 0 || timeCost == 0 || threads == 0 {
		return false
	}
	salt, err := decodeBase64(parts[4])
	if err != nil {
		return false
	}
	want, err := decodeBase64(parts[5])
	if err != nil || len(want) == 0 {
		return false
	}
	got := argon2.IDKey([]byte(password), salt, timeCost, memory, threads, uint32(len(want)))
	return subtle.ConstantTimeCompare(got, want) == 1
}

func decodeBase64(value string) ([]byte, error) {
	if data, err := base64.RawStdEncoding.DecodeString(strings.TrimRight(value, "=")); err == nil {
		return data, nil
	}
	return base64.StdEncoding.DecodeString(value)
}
