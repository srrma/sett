package security

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

const (
	secretKeyBytes = 32
	nonceBytes     = 12
)

// LoadOrCreateSecretKey returns the one AES-256-GCM key per installation,
// created on first boot. Losing it means re-entering the secrets it protects,
// which is why it is never derived from the database.
func LoadOrCreateSecretKey(dataDir string) ([]byte, error) {
	path := filepath.Join(dataDir, "secret.key")
	if data, err := os.ReadFile(path); err == nil {
		if len(data) != secretKeyBytes {
			return nil, fmt.Errorf(
				"the secret key at %s is the wrong size. Restore it from a backup, or delete it to start over (which loses saved passwords)",
				path,
			)
		}
		// A restore from a backup or a copy made by hand can leave the key
		// readable by every account on the machine; it is closed again on
		// every start.
		_ = os.Chmod(path, 0o600)
		return data, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}

	key := make([]byte, secretKeyBytes)
	if _, err := rand.Read(key); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(dataDir, 0o750); err != nil {
		return nil, err
	}
	if err := os.WriteFile(path, key, 0o600); err != nil {
		return nil, err
	}
	_ = os.Chmod(path, 0o600)
	return key, nil
}

// EncryptSecret returns `v1:<nonce_b64>:<ciphertext_b64>`, the format the
// Node build wrote.
func EncryptSecret(key []byte, plaintext string) (string, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	sealed := gcm.Seal(nil, nonce, []byte(plaintext), nil)
	return fmt.Sprintf("v1:%s:%s",
		base64.StdEncoding.EncodeToString(nonce),
		base64.StdEncoding.EncodeToString(sealed),
	), nil
}

var ErrUnreadableSecret = errors.New("this secret was written by a newer version of Hearth and cannot be read here")

func DecryptSecret(key []byte, stored string) (string, error) {
	parts := strings.Split(stored, ":")
	if len(parts) != 3 || parts[0] != "v1" || parts[1] == "" || parts[2] == "" {
		return "", ErrUnreadableSecret
	}
	nonce, err := base64.StdEncoding.DecodeString(parts[1])
	if err != nil {
		return "", ErrUnreadableSecret
	}
	payload, err := base64.StdEncoding.DecodeString(parts[2])
	if err != nil {
		return "", ErrUnreadableSecret
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	plain, err := gcm.Open(nil, nonce, payload, nil)
	if err != nil {
		return "", ErrUnreadableSecret
	}
	return string(plain), nil
}
