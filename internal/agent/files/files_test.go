package files

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/srrma/hearth/internal/agent/fsguard"
)

func newScope(t *testing.T) *fsguard.Scope {
	t.Helper()
	root := filepath.Join(t.TempDir(), "data")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	scope, err := fsguard.OpenScope(root)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { scope.Close() })
	return scope
}

func TestReadCapsAtLimit(t *testing.T) {
	scope := newScope(t)
	big := strings.Repeat("a", 3*1024*1024)
	if err := os.WriteFile(filepath.Join(scope.Root(), "big.log"), []byte(big), 0o644); err != nil {
		t.Fatal(err)
	}
	file, err := Read(scope, "big.log", 1024)
	if err != nil {
		t.Fatal(err)
	}
	if len(file.Content) != 1024 || !file.Truncated || file.Size != int64(len(big)) {
		t.Fatalf("read = %d bytes, truncated %v, size %d", len(file.Content), file.Truncated, file.Size)
	}
	full, err := Read(scope, "big.log", 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(full.Content) != MaxReadBytes || !full.Truncated {
		t.Fatalf("default cap = %d", len(full.Content))
	}
}

func TestWriteBackupOnlyWhenThereWasAFile(t *testing.T) {
	scope := newScope(t)
	if err := os.Mkdir(filepath.Join(scope.Root(), "config"), 0o755); err != nil {
		t.Fatal(err)
	}
	backup, err := Write(scope, "config/new.txt", "one", true)
	if err != nil {
		t.Fatal(err)
	}
	if backup != nil {
		t.Fatalf("backup on first write = %v", *backup)
	}
	backup, err = Write(scope, "config/new.txt", "two", true)
	if err != nil {
		t.Fatal(err)
	}
	if backup == nil || *backup != "config/new.txt.bak.1" {
		t.Fatalf("backup = %v", backup)
	}
	data, err := os.ReadFile(filepath.Join(scope.Root(), "config", "new.txt.bak.1"))
	if err != nil || string(data) != "one" {
		t.Fatalf("backup content = %q %v", data, err)
	}
}

func TestWriteNeverReplacesAFolder(t *testing.T) {
	scope := newScope(t)
	dir := filepath.Join(scope.Root(), "world")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "level.dat"), []byte("keep"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := Write(scope, "world", "text", true); err == nil || !strings.Contains(err.Error(), "folder with that name") {
		t.Fatalf("err = %v", err)
	}
	data, _ := os.ReadFile(filepath.Join(dir, "level.dat"))
	if string(data) != "keep" {
		t.Fatal("the folder was damaged")
	}
	if _, err := os.Stat(filepath.Join(scope.Root(), "world.bak.1")); err == nil {
		t.Fatal("a backup of the folder was made")
	}
}

func TestRenameRefusesExisting(t *testing.T) {
	scope := newScope(t)
	for _, name := range []string{"a.txt", "b.txt"} {
		if err := os.WriteFile(filepath.Join(scope.Root(), name), []byte(name), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	err := Rename(scope, "a.txt", "b.txt")
	var opErr *FileOperationError
	if !errors.As(err, &opErr) || opErr.RPCCode != -32003 {
		t.Fatalf("err = %v", err)
	}
	if err := Rename(scope, "a.txt", "c.txt"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(scope.Root(), "c.txt")); err != nil {
		t.Fatal("rename did not move the file")
	}
}

func TestUploadRefusesPlantedStagingLink(t *testing.T) {
	scope := newScope(t)
	outside := filepath.Join(filepath.Dir(scope.Root()), "outside")
	if err := os.Mkdir(outside, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(scope.Root(), ".hearth-tmp")); err != nil {
		t.Fatal(err)
	}
	_, err := Upload(scope, "notes.txt", strings.NewReader("hello"), 0)
	var forbiddenErr *fsguard.ForbiddenPathError
	if !errors.As(err, &forbiddenErr) {
		t.Fatalf("err = %v", err)
	}
	entries, _ := os.ReadDir(outside)
	if len(entries) != 0 {
		t.Fatal("the upload wrote outside the scope")
	}
}

func TestUploadStagesAndCleans(t *testing.T) {
	scope := newScope(t)
	written, err := Upload(scope, "notes.txt", strings.NewReader("hello world"), 0)
	if err != nil || written != 11 {
		t.Fatalf("upload = %d %v", written, err)
	}
	data, _ := os.ReadFile(filepath.Join(scope.Root(), "notes.txt"))
	if string(data) != "hello world" {
		t.Fatalf("content = %q", data)
	}
	entries, err := os.ReadDir(filepath.Join(scope.Root(), ".hearth-tmp"))
	if err != nil || len(entries) != 0 {
		t.Fatalf("staging left entries: %v %v", entries, err)
	}
	if _, err := Upload(scope, "too-big.bin", strings.NewReader("0123456789"), 4); err == nil {
		t.Fatal("an oversized upload was accepted")
	}
	if _, err := os.Stat(filepath.Join(scope.Root(), "too-big.bin")); err == nil {
		t.Fatal("a partial upload landed")
	}
}

func TestRemoveRules(t *testing.T) {
	scope := newScope(t)
	if err := Remove(scope, ""); err == nil {
		t.Fatal("the root was removed")
	}
	full := filepath.Join(scope.Root(), "full")
	if err := os.Mkdir(full, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(full, "keep.txt"), []byte("keep"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := Remove(scope, "full"); err == nil {
		t.Fatal("a non-empty folder was removed")
	}
	if _, err := os.Stat(filepath.Join(full, "keep.txt")); err != nil {
		t.Fatal("the contents are gone")
	}
}

func TestZipAndUnzipRoundTrip(t *testing.T) {
	scope := newScope(t)
	source := filepath.Join(scope.Root(), "world", "region")
	if err := os.MkdirAll(source, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(scope.Root(), "world", "level.dat"), []byte("world data"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "r.0.0.mca"), []byte("chunk"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := ZipDir(scope, "world", "world.tar.gz"); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(scope.Root(), "restored")
	if err := os.Mkdir(target, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := Unzip(scope, "world.tar.gz", "restored"); err != nil {
		t.Fatal(err)
	}
	level, _ := os.ReadFile(filepath.Join(target, "level.dat"))
	chunk, _ := os.ReadFile(filepath.Join(target, "region", "r.0.0.mca"))
	if string(level) != "world data" || string(chunk) != "chunk" {
		t.Fatalf("restored %q %q", level, chunk)
	}
}

func TestUnzipRefusesTraversalAndLinks(t *testing.T) {
	scope := newScope(t)
	target := filepath.Join(scope.Root(), "target")
	if err := os.Mkdir(target, 0o755); err != nil {
		t.Fatal(err)
	}

	build := func(name string, typeflag byte) {
		var buf bytes.Buffer
		gz := gzip.NewWriter(&buf)
		tw := tar.NewWriter(gz)
		payload := []byte("evil")
		header := &tar.Header{Name: name, Mode: 0o644, Size: int64(len(payload)), Typeflag: typeflag}
		if typeflag == tar.TypeSymlink {
			header.Size = 0
			header.Linkname = "/etc/passwd"
		}
		if err := tw.WriteHeader(header); err != nil {
			t.Fatal(err)
		}
		if typeflag != tar.TypeSymlink {
			if _, err := tw.Write(payload); err != nil {
				t.Fatal(err)
			}
		}
		tw.Close()
		gz.Close()
		if err := os.WriteFile(filepath.Join(scope.Root(), "evil.tar.gz"), buf.Bytes(), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	build("../evil.txt", tar.TypeReg)
	if err := Unzip(scope, "evil.tar.gz", "target"); err == nil {
		t.Fatal("a traversal archive was unpacked")
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(scope.Root()), "evil.txt")); err == nil {
		t.Fatal("the archive wrote outside the root")
	}

	build("link", tar.TypeSymlink)
	if err := Unzip(scope, "evil.tar.gz", "target"); err == nil {
		t.Fatal("a symlink archive was unpacked")
	}
}

func TestLooksBinary(t *testing.T) {
	if !LooksBinary("world.wld", []byte("plain")) {
		t.Fatal("a .wld file is not binary")
	}
	if !LooksBinary("x", []byte{0, 1, 2}) {
		t.Fatal("a NUL byte is not binary")
	}
	if LooksBinary("x", []byte("plain text\n")) {
		t.Fatal("plain text is binary")
	}
}

var _ io.Reader
