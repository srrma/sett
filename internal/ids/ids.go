// Package ids makes short, URL-safe, unguessable ids for rows we create.
package ids

import (
	"crypto/rand"
	"encoding/base64"
	"fmt"
)

// NewID returns 12 URL-safe characters, the length every text primary key uses.
func NewID() string {
	return randomToken(9)[:12]
}

// RandomToken returns 32 random bytes, base64url encoded, for sessions and
// pairing tokens that must never be guessable.
func RandomToken() string {
	return randomToken(32)
}

// RandomTokenN is a token of a caller-chosen byte length, for values that are
// pasted by a person (pairing) rather than stored.
func RandomTokenN(size int) string {
	return randomToken(size)
}

// RandomToken16 is the shorter token the CSRF cookie carries.
func RandomToken16() string {
	return randomToken(16)
}

func randomToken(size int) string {
	b := make([]byte, size)
	if _, err := rand.Read(b); err != nil {
		panic(fmt.Sprintf("crypto/rand: %v", err))
	}
	return base64.RawURLEncoding.EncodeToString(b)
}
