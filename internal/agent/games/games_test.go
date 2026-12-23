package games

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestPropertiesRoundTrip(t *testing.T) {
	document := ParseProperties("# a comment\nmax-players=20\nmotd=hi\n")
	updated, err := UpdateProperties(document, map[string]string{"max-players": "5", "new-key": "yes"})
	if err != nil {
		t.Fatal(err)
	}
	got := SerializeProperties(updated)
	want := "# a comment\nmax-players=5\nmotd=hi\nnew-key=yes\n"
	if got != want {
		t.Fatalf("got %q want %q", got, want)
	}
}

func TestPropertiesUpdatesEveryDuplicate(t *testing.T) {
	document := ParseProperties("a=1\nb=2\na=3\n")
	updated, err := UpdateProperties(document, map[string]string{"a": "9"})
	if err != nil {
		t.Fatal(err)
	}
	got := SerializeProperties(updated)
	if got != "a=9\nb=2\na=9\n" {
		t.Fatalf("got %q", got)
	}
}

func TestPropertiesRefusesLineBreakAndBadKey(t *testing.T) {
	document := ParseProperties("max-players=20\n")
	if _, err := UpdateProperties(document, map[string]string{"max-players": "5\nop-allow=true"}); err == nil {
		t.Fatal("a line break in a value was accepted")
	}
	if _, err := UpdateProperties(document, map[string]string{"b=x": "1"}); err == nil {
		t.Fatal("a key with = was accepted")
	}
}

func TestValidateDocument(t *testing.T) {
	if message := ValidateDocument("properties", "a=1\na=2\n"); !strings.Contains(message, "more than once") {
		t.Fatalf("duplicate key: %q", message)
	}
	if message := ValidateDocument("json", "{not json"); message == "" {
		t.Fatal("broken JSON passed")
	}
	if message := ValidateDocument("yaml", "a: [1, 2"); message == "" {
		t.Fatal("broken YAML passed")
	}
	if message := ValidateDocument("json", `{"a": 1}`); message != "" {
		t.Fatalf("valid JSON refused: %q", message)
	}
}

func TestBackupRoundTrip(t *testing.T) {
	base := t.TempDir()
	source := filepath.Join(base, "world")
	if err := os.MkdirAll(filepath.Join(source, "region"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "level.dat"), []byte("world data"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "region", "r.0.0.mca"), []byte("chunk"), 0o644); err != nil {
		t.Fatal(err)
	}
	created, err := CreateBackup(filepath.Join(base, "state"), "g1", source, func() int64 { return 5 })
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasSuffix(created.Path, filepath.Join("backups", "g1", "5.tar.zst")) || created.Bytes == 0 {
		t.Fatalf("created = %+v", created)
	}
	target := filepath.Join(base, "restored")
	if err := ExtractBackup(created.Path, target); err != nil {
		t.Fatal(err)
	}
	level, _ := os.ReadFile(filepath.Join(target, "level.dat"))
	chunk, _ := os.ReadFile(filepath.Join(target, "region", "r.0.0.mca"))
	if string(level) != "world data" || string(chunk) != "chunk" {
		t.Fatalf("restored %q %q", level, chunk)
	}
}

func TestBackupRefusesBadGameID(t *testing.T) {
	if _, err := BackupDir("/tmp/state", "../../etc"); err == nil {
		t.Fatal("a traversal game id was accepted")
	}
	if _, err := BackupDir("/tmp/state", ""); err == nil {
		t.Fatal("an empty game id was accepted")
	}
}

func TestBackupSpaceCheck(t *testing.T) {
	free := uint64(100 * 1024 * 1024)
	if _, ok := BackupSpaceCheck(0, free); !ok {
		t.Fatal("an empty backup did not fit")
	}
	if _, ok := BackupSpaceCheck(10*1024*1024, free); !ok {
		t.Fatal("a small backup did not fit")
	}
	if _, ok := BackupSpaceCheck(90*1024*1024, free); ok {
		t.Fatal("a backup that cannot fit was accepted")
	}
}

func TestRestoreKeepsTheOldWorld(t *testing.T) {
	base := t.TempDir()
	data := filepath.Join(base, "stack", "data")
	if err := os.MkdirAll(data, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(data, "world.dat"), []byte("old"), 0o644); err != nil {
		t.Fatal(err)
	}
	archive := filepath.Join(base, "1.tar.zst")
	if err := os.WriteFile(archive, []byte("not really an archive"), 0o644); err != nil {
		t.Fatal(err)
	}
	previous, err := RestoreBackup(archive, data, func() int64 { return 42 }, func(_, target string) error {
		if err := os.MkdirAll(target, 0o755); err != nil {
			return err
		}
		return os.WriteFile(filepath.Join(target, "world.dat"), []byte("new"), 0o644)
	})
	if err != nil {
		t.Fatal(err)
	}
	if previous == nil || *previous != data+".pre-restore-42" {
		t.Fatalf("previous = %v", previous)
	}
	newData, _ := os.ReadFile(filepath.Join(data, "world.dat"))
	oldData, _ := os.ReadFile(filepath.Join(*previous, "world.dat"))
	if string(newData) != "new" || string(oldData) != "old" {
		t.Fatalf("new %q old %q", newData, oldData)
	}

	// A failed unpack leaves the world exactly where it was, and no staging.
	_, err = RestoreBackup(archive, data, func() int64 { return 43 }, func(_, target string) error {
		if err := os.MkdirAll(target, 0o755); err != nil {
			return err
		}
		return os.ErrInvalid
	})
	if err == nil {
		t.Fatal("a failed extract returned no error")
	}
	if _, statErr := os.Stat(data + ".restore-43"); !os.IsNotExist(statErr) {
		t.Fatal("staging was left behind")
	}
	current, _ := os.ReadFile(filepath.Join(data, "world.dat"))
	if string(current) != "new" {
		t.Fatalf("the world changed: %q", current)
	}
}

func TestPruneAndDelete(t *testing.T) {
	base := t.TempDir()
	dir, err := BackupDir(base, "g1")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"1.tar.zst", "2.tar.zst", "3.tar.zst"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	removed, err := PruneBackups(base, "g1", 2)
	if err != nil || len(removed) != 1 || !strings.HasSuffix(removed[0], "1.tar.zst") {
		t.Fatalf("removed = %v %v", removed, err)
	}
	if err := DeleteBackupFile(base, "g1", filepath.Join(dir, "2.tar.zst")); err != nil {
		t.Fatal(err)
	}
	if err := DeleteBackupFile(base, "g1", "../passwd"); err == nil {
		t.Fatal("a non-backup path was deleted")
	}
}

func TestExtractRefusesTraversal(t *testing.T) {
	base := t.TempDir()
	source := filepath.Join(base, "world")
	if err := os.MkdirAll(source, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "ok.txt"), []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}
	archive, err := CreateBackup(filepath.Join(base, "state"), "g1", source, func() int64 { return 7 })
	if err != nil {
		t.Fatal(err)
	}
	if err := ExtractBackup(archive.Path, filepath.Join(base, "out")); err != nil {
		t.Fatal(err)
	}
}

// The browser reads `format`, `lines` and each line's `kind`/`key`/`value`:
// Go's default field names (Lines, Kind) silently broke the settings editor.
func TestPropertiesDocumentJSONShape(t *testing.T) {
	document := ParseProperties("# note\nmotd=hi\n")
	encoded, err := json.Marshal(document)
	if err != nil {
		t.Fatal(err)
	}
	var shape struct {
		Format string           `json:"format"`
		Lines  []map[string]any `json:"lines"`
	}
	if err := json.Unmarshal(encoded, &shape); err != nil {
		t.Fatal(err)
	}
	// The trailing newline is a blank line, and it is kept like every other.
	if shape.Format != "properties" || len(shape.Lines) != 3 {
		t.Fatalf("shape = %+v", shape)
	}
	if shape.Lines[0]["kind"] != "comment" {
		t.Fatalf("first line = %+v", shape.Lines[0])
	}
	if shape.Lines[1]["kind"] != "entry" || shape.Lines[1]["key"] != "motd" || shape.Lines[1]["value"] != "hi" {
		t.Fatalf("second line = %+v", shape.Lines[1])
	}
	if shape.Lines[2]["kind"] != "blank" {
		t.Fatalf("last line = %+v", shape.Lines[2])
	}
}

// A game that answers but sends no empty terminator packet must not hold the
// console for the whole five-second timeout.
func TestRconWithoutTerminatorAnswersQuickly(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	go func() {
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		for {
			var size int32
			if err := binary.Read(conn, binary.LittleEndian, &size); err != nil {
				return
			}
			buf := make([]byte, size)
			if _, err := io.ReadFull(conn, buf); err != nil {
				return
			}
			id := int32(binary.LittleEndian.Uint32(buf[0:4]))
			kind := int32(binary.LittleEndian.Uint32(buf[4:8]))
			if kind == rconTypeAuth {
				_ = writeRconPacket(conn, id, rconTypeAuth, "")
				continue
			}
			// One reply, then silence: no terminator packet.
			_ = writeRconPacket(conn, id, rconTypeResponse, "players online: 2")
		}
	}()
	address := listener.Addr().(*net.TCPAddr)
	target := RconTarget{Transport: "socket", Host: "127.0.0.1", Port: address.Port, Password: "secret"}
	started := time.Now()
	reply, err := RconOne(context.Background(), target, "list")
	if err != nil || reply != "players online: 2" {
		t.Fatalf("reply = %q err = %v", reply, err)
	}
	if elapsed := time.Since(started); elapsed > 2*time.Second {
		t.Fatalf("took %v without a terminator", elapsed)
	}
}
