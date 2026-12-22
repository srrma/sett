package security

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/pem"
	"fmt"
	"os"
	"path/filepath"
)

type HubKey struct {
	Private         ed25519.PrivateKey
	PublicKeyBase64 string
	// PublicKeySSH is the compact OpenSSH form used in the install command:
	// `ssh-ed25519<base64>` with no space, so the shell sees one token. The
	// agent's parser accepts either that or the standard spaced form.
	PublicKeySSH string
}

// LoadOrCreateHubKey reads $HEARTH_DATA_DIR/hub.key, creating a PKCS8 PEM
// ed25519 key with mode 0600 on first boot.
func LoadOrCreateHubKey(dataDir string) (HubKey, error) {
	path := filepath.Join(dataDir, "hub.key")
	if data, err := os.ReadFile(path); err == nil {
		block, _ := pem.Decode(data)
		if block == nil {
			return HubKey{}, fmt.Errorf("the Hearth key at %s is not a PEM key", path)
		}
		parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
		if err != nil {
			return HubKey{}, fmt.Errorf("read %s: %w", path, err)
		}
		key, ok := parsed.(ed25519.PrivateKey)
		if !ok {
			return HubKey{}, fmt.Errorf("the Hearth key at %s is not an ed25519 key", path)
		}
		return hubKeyFromPrivate(key)
	} else if !os.IsNotExist(err) {
		return HubKey{}, err
	}

	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return HubKey{}, err
	}
	_, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return HubKey{}, err
	}
	der, err := x509.MarshalPKCS8PrivateKey(private)
	if err != nil {
		return HubKey{}, err
	}
	if err := os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), 0o600); err != nil {
		return HubKey{}, err
	}
	_ = os.Chmod(path, 0o600)
	return hubKeyFromPrivate(private)
}

// NewEphemeralHubKey makes a fresh key pair for tests, never written to disk.
func NewEphemeralHubKey() (HubKey, error) {
	_, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return HubKey{}, err
	}
	return hubKeyFromPrivate(private)
}

func hubKeyFromPrivate(private ed25519.PrivateKey) (HubKey, error) {
	public := private.Public().(ed25519.PublicKey)
	spki, err := x509.MarshalPKIXPublicKey(public)
	if err != nil {
		return HubKey{}, err
	}
	blob := make([]byte, 0, 4+11+4+32)
	blob = binary.BigEndian.AppendUint32(blob, uint32(len("ssh-ed25519")))
	blob = append(blob, "ssh-ed25519"...)
	blob = binary.BigEndian.AppendUint32(blob, uint32(len(public)))
	blob = append(blob, public...)
	return HubKey{
		Private:         private,
		PublicKeyBase64: base64.StdEncoding.EncodeToString(spki),
		PublicKeySSH:    "ssh-ed25519" + base64.StdEncoding.EncodeToString(blob),
	}, nil
}

// ParseAgentPublicKey reads the SPKI base64 an agent sends at pairing.
func ParseAgentPublicKey(value string) (ed25519.PublicKey, bool) {
	der, err := base64.StdEncoding.DecodeString(value)
	if err != nil {
		return nil, false
	}
	parsed, err := x509.ParsePKIXPublicKey(der)
	if err != nil {
		return nil, false
	}
	public, ok := parsed.(ed25519.PublicKey)
	return public, ok
}

func SignNonce(private ed25519.PrivateKey, nonce string) string {
	return base64.StdEncoding.EncodeToString(ed25519.Sign(private, []byte(nonce)))
}

func VerifyAgentNonce(public ed25519.PublicKey, nonce, signature string) bool {
	raw, err := base64.StdEncoding.DecodeString(signature)
	if err != nil {
		return false
	}
	return ed25519.Verify(public, []byte(nonce), raw)
}
