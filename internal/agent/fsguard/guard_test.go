package fsguard

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestValidateRelPath(t *testing.T) {
	for _, good := range []string{"a.txt", "dir/sub/file", "a b", "config/server.properties"} {
		if _, err := ValidateRelPath(good); err != nil {
			t.Fatalf("%q refused: %v", good, err)
		}
	}
	for _, bad := range []string{
		"", "/etc/passwd", "../secret", "a/../../b", "a//b", "a/./b", "a\\b",
		"a%2fb", "a%2Fb", "a%5cb", "a\x00b",
	} {
		if _, err := ValidateRelPath(bad); err == nil {
			t.Fatalf("%q accepted", bad)
		}
	}
	long := ""
	for i := 0; i < 65; i++ {
		long += "a/"
	}
	if _, err := ValidateRelPath(long + "a"); err == nil {
		t.Fatal("65 segments accepted")
	}
}

func TestScopeRefusesSymlinkEscape(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "root")
	outside := filepath.Join(base, "outside")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "link")); err != nil {
		t.Fatal(err)
	}
	scope, err := OpenScope(root)
	if err != nil {
		t.Fatal(err)
	}
	defer scope.Close()

	if _, err := scope.OS().Open("link/secret.txt"); err == nil {
		t.Fatal("the scope read through a link that leaves it")
	} else {
		var forbiddenErr *ForbiddenPathError
		if !errors.As(mapError(err), &forbiddenErr) {
			t.Fatalf("escape error was not mapped: %v", err)
		}
	}
	if _, err := scope.OS().Open("missing.txt"); err == nil {
		t.Fatal("a missing file opened")
	}
}
