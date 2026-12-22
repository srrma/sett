package security

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestPasswordRoundTrip(t *testing.T) {
	hash, err := HashPassword("correct horse battery")
	if err != nil {
		t.Fatal(err)
	}
	if !VerifyPassword(hash, "correct horse battery") {
		t.Fatal("the right password was refused")
	}
	if VerifyPassword(hash, "wrong password") {
		t.Fatal("the wrong password was accepted")
	}
	if VerifyPassword("not-a-hash", "whatever") {
		t.Fatal("a malformed hash was accepted")
	}
	if err := AssertPasswordAcceptable("short"); err == nil {
		t.Fatal("a short password passed")
	}
	if err := AssertPasswordAcceptable("long enough password"); err != nil {
		t.Fatal(err)
	}
}

func TestSecretRoundTrip(t *testing.T) {
	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i)
	}
	stored, err := EncryptSecret(key, "rcon-password")
	if err != nil {
		t.Fatal(err)
	}
	if stored[:3] != "v1:" {
		t.Fatalf("unexpected format %q", stored)
	}
	plain, err := DecryptSecret(key, stored)
	if err != nil || plain != "rcon-password" {
		t.Fatalf("decrypt = %q, %v", plain, err)
	}
	otherKey := make([]byte, 32)
	if _, err := DecryptSecret(otherKey, stored); err == nil {
		t.Fatal("the wrong key decrypted a secret")
	}
}

func TestSecretKeyFile(t *testing.T) {
	dir := t.TempDir()
	key, err := LoadOrCreateSecretKey(dir)
	if err != nil {
		t.Fatal(err)
	}
	again, err := LoadOrCreateSecretKey(dir)
	if err != nil {
		t.Fatal(err)
	}
	if string(key) != string(again) {
		t.Fatal("the key changed between loads")
	}
	info, err := os.Stat(filepath.Join(dir, "secret.key"))
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("mode = %o, want 600", info.Mode().Perm())
	}
}

func TestLoginLimiter(t *testing.T) {
	now := int64(0)
	limiter := NewLoginLimiter(LimiterOptions{
		Limit: 2, Window: time.Minute, BaseBlock: time.Minute, MaxBlock: 5 * time.Minute,
		Now: func() int64 { return now },
	})
	if !limiter.Check("ip").Allowed {
		t.Fatal("a fresh key was blocked")
	}
	limiter.RecordFailure("ip")
	limiter.RecordFailure("ip") // limit reached, blocked
	decision := limiter.Check("ip")
	if decision.Allowed || decision.RetryAfterSeconds != 60 {
		t.Fatalf("expected a 60s block, got %+v", decision)
	}
	now += 61_000
	if !limiter.Check("ip").Allowed {
		t.Fatal("the block did not expire")
	}
	limiter.RecordFailure("ip")
	limiter.RecordFailure("ip")
	if d := limiter.Check("ip"); d.Allowed || d.RetryAfterSeconds != 120 {
		t.Fatalf("expected the block to double, got %+v", d)
	}
	limiter.Reset("ip")
	if !limiter.Check("ip").Allowed {
		t.Fatal("reset did not clear the entry")
	}
}

func TestWindowLimiter(t *testing.T) {
	now := int64(0)
	limiter := NewWindowLimiter(2, time.Minute, func() int64 { return now })
	for i := 0; i < 2; i++ {
		if !limiter.Hit("game").Allowed {
			t.Fatalf("hit %d was refused", i)
		}
	}
	if limiter.Hit("game").Allowed {
		t.Fatal("the third hit was allowed")
	}
	now += 61_000
	if !limiter.Hit("game").Allowed {
		t.Fatal("a new window did not reset the count")
	}
}

func TestHubKey(t *testing.T) {
	dir := t.TempDir()
	key, err := LoadOrCreateHubKey(dir)
	if err != nil {
		t.Fatal(err)
	}
	again, err := LoadOrCreateHubKey(dir)
	if err != nil {
		t.Fatal(err)
	}
	if key.PublicKeyBase64 != again.PublicKeyBase64 {
		t.Fatal("the hub key changed between loads")
	}
	if key.PublicKeySSH[:11] != "ssh-ed25519" {
		t.Fatalf("ssh form = %q", key.PublicKeySSH[:12])
	}
	public, ok := ParseAgentPublicKey(key.PublicKeyBase64)
	if !ok {
		t.Fatal("the public key did not parse")
	}
	signature := SignNonce(key.Private, "nonce")
	if !VerifyAgentNonce(public, "nonce", signature) {
		t.Fatal("a valid signature was refused")
	}
	if VerifyAgentNonce(public, "other", signature) {
		t.Fatal("a signature verified for the wrong nonce")
	}
}
