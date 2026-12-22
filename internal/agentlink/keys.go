// Package agentlink is the outbound connection a remote machine's agent keeps
// to Hearth: trust on first use for the hub key, an ed25519 identity, a
// handshake, then the RPC dispatcher.
package agentlink

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/pem"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/srrma/hearth/internal/security"
)

type AgentKey struct {
	Private         ed25519.PrivateKey
	PublicKeyBase64 string
}

// LoadOrCreateAgentKey creates the agent identity once and keeps it across
// restarts and re-pairs.
func LoadOrCreateAgentKey(dir string) (AgentKey, error) {
	path := filepath.Join(dir, "agent.key")
	if data, err := os.ReadFile(path); err == nil {
		block, _ := pem.Decode(data)
		if block == nil {
			return AgentKey{}, fmt.Errorf("the agent key at %s is not a PEM key", path)
		}
		parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
		if err != nil {
			return AgentKey{}, err
		}
		private, ok := parsed.(ed25519.PrivateKey)
		if !ok {
			return AgentKey{}, fmt.Errorf("the agent key at %s is not an ed25519 key", path)
		}
		return agentKeyFrom(private)
	} else if !errors.Is(err, os.ErrNotExist) {
		return AgentKey{}, err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return AgentKey{}, err
	}
	_, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return AgentKey{}, err
	}
	der, err := x509.MarshalPKCS8PrivateKey(private)
	if err != nil {
		return AgentKey{}, err
	}
	if err := os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), 0o600); err != nil {
		return AgentKey{}, err
	}
	_ = os.Chmod(path, 0o600)
	return agentKeyFrom(private)
}

func agentKeyFrom(private ed25519.PrivateKey) (AgentKey, error) {
	public := private.Public().(ed25519.PublicKey)
	spki, err := x509.MarshalPKIXPublicKey(public)
	if err != nil {
		return AgentKey{}, err
	}
	return AgentKey{Private: private, PublicKeyBase64: base64.StdEncoding.EncodeToString(spki)}, nil
}

// HubKeyObject accepts either `ssh-ed25519 <b64>` (compact or spaced) or a
// base64 SPKI DER public key.
func HubKeyObject(value string) (ed25519.PublicKey, error) {
	trimmed := strings.TrimSpace(value)
	if strings.HasPrefix(trimmed, "ssh-ed25519") {
		blob, err := base64.StdEncoding.DecodeString(strings.TrimSpace(strings.TrimPrefix(trimmed, "ssh-ed25519")))
		if err != nil {
			return nil, errors.New("That hub key is not an ed25519 key.")
		}
		algorithm, next := readSSHBytes(blob, 0)
		if string(algorithm) != "ssh-ed25519" {
			return nil, errors.New("That hub key is not an ed25519 key.")
		}
		key, _ := readSSHBytes(blob, next)
		if len(key) != ed25519.PublicKeySize {
			return nil, errors.New("That hub key is not an ed25519 key.")
		}
		return ed25519.PublicKey(key), nil
	}
	public, ok := security.ParseAgentPublicKey(trimmed)
	if !ok {
		return nil, errors.New("That hub key is not readable.")
	}
	return public, nil
}

func readSSHBytes(blob []byte, offset int) ([]byte, int) {
	if len(blob) < offset+4 {
		return nil, len(blob)
	}
	length := binary.BigEndian.Uint32(blob[offset:])
	start := offset + 4
	if len(blob) < start+int(length) {
		return nil, len(blob)
	}
	return blob[start : start+int(length)], start + int(length)
}

var ErrHubKeyChanged = errors.New(
	"The hub key changed. If you reinstalled Hearth on purpose, run the install command again with --accept-new-hub.",
)

var ErrHubNotProven = errors.New(
	"Hearth did not sign its challenge with the hub key, so this machine will not connect. " +
		"Someone may be between this machine and Hearth. If Hearth itself is older than this " +
		"agent, update Hearth.",
)

type StatePaths struct {
	KeyDir    string
	HubPin    string
	HostToken string
}

func AgentStatePaths(dataDir string) StatePaths {
	return StatePaths{
		KeyDir:    filepath.Join(dataDir, "agent"),
		HubPin:    filepath.Join(dataDir, "agent", "hub.pub"),
		HostToken: filepath.Join(dataDir, "agent", "host.token"),
	}
}

// PinnedHubKey is the hub key this agent already trusts, as it was pinned;
// "" on first contact.
func PinnedHubKey(pinPath string) string {
	data, err := os.ReadFile(pinPath)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(data))
}

// PinHubKey is trust on first use: remember the first hub key, refuse a
// changed one unless told.
func PinHubKey(pinPath, hubKey string, acceptNewHub bool) error {
	if existing := PinnedHubKey(pinPath); existing != "" {
		if existing == hubKey {
			return nil
		}
		if !acceptNewHub {
			return ErrHubKeyChanged
		}
	}
	if err := os.MkdirAll(filepath.Dir(pinPath), 0o700); err != nil {
		return err
	}
	if err := os.WriteFile(pinPath, []byte(hubKey+"\n"), 0o600); err != nil {
		return err
	}
	return os.Chmod(pinPath, 0o600)
}

func ReadHostToken(path string) string {
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(data))
}

func WritePrivate(path, text string) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
		return err
	}
	return os.Chmod(path, 0o600)
}
