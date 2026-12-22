package games

import (
	"archive/tar"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/klauspost/compress/zstd"
	"golang.org/x/sys/unix"
)

// A backup is the whole data folder as one archive, written outside the stack
// so a compose edit or a stack delete can never take the only copy with it.
// Hearth writes the archive itself (tar + zstd in-process), so no separate
// `tar` or `zstd` program has to be installed beside it.

type BackupResult struct {
	Path  string
	Bytes int64
}

// InsufficientDiskError is a refusal the HTTP layer turns into "not enough
// disk space", not a 500.
type InsufficientDiskError struct {
	Message string
}

func (e *InsufficientDiskError) Error() string { return e.Message }

func dirSize(root string) (uint64, error) {
	var total uint64
	err := filepath.WalkDir(root, func(name string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.Type().IsRegular() {
			info, err := entry.Info()
			if err != nil {
				return err
			}
			total += uint64(info.Size())
		}
		return nil
	})
	return total, err
}

func formatMb(bytes uint64) uint64 {
	return (bytes + 1024*1024 - 1) / (1024 * 1024)
}

// BackupSpaceCheck: the archive is roughly the data plus compressed overhead;
// leave a margin so a backup that would fill the disk is refused before it
// writes anything.
func BackupSpaceCheck(sourceBytes, freeBytes uint64) (uint64, bool) {
	needed := sourceBytes + sourceBytes/10
	if sourceBytes%10 != 0 {
		needed++
	}
	needed += 64 * 1024 * 1024
	return needed, freeBytes >= needed
}

func AssertRoomForBackup(backupDirectory, sourceDir string) error {
	if err := os.MkdirAll(backupDirectory, 0o700); err != nil {
		return err
	}
	var stat unix.Statfs_t
	if err := unix.Statfs(backupDirectory, &stat); err != nil {
		return err
	}
	free := stat.Bavail * uint64(stat.Bsize)
	source, err := dirSize(sourceDir)
	if err != nil {
		return err
	}
	needed, ok := BackupSpaceCheck(source, free)
	if !ok {
		return &InsufficientDiskError{Message: fmt.Sprintf(
			"There is not enough free disk space for a backup: it needs about %d MB and this machine has %d MB free.",
			formatMb(needed), formatMb(free),
		)}
	}
	return nil
}

var gameIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

func BackupDir(dataDir, gameID string) (string, error) {
	// The id becomes a path, so it gets the shape of an id before it is used as one.
	if !gameIDPattern.MatchString(gameID) {
		return "", errors.New("That is not a game id.")
	}
	return filepath.Join(dataDir, "backups", gameID), nil
}

func CreateBackup(dataDir, gameID, sourceDir string, now func() int64) (BackupResult, error) {
	dir, err := BackupDir(dataDir, gameID)
	if err != nil {
		return BackupResult{}, err
	}
	if err := AssertRoomForBackup(dir, sourceDir); err != nil {
		return BackupResult{}, err
	}
	if now == nil {
		now = func() int64 { return time.Now().UnixMilli() }
	}
	target := filepath.Join(dir, fmt.Sprintf("%d.tar.zst", now()))
	if err := archiveDirectory(sourceDir, target); err != nil {
		_ = os.Remove(target)
		return BackupResult{}, fmt.Errorf("The backup could not be written: %v", err)
	}
	info, err := os.Stat(target)
	if err != nil {
		return BackupResult{}, err
	}
	return BackupResult{Path: target, Bytes: info.Size()}, nil
}

func archiveDirectory(sourceDir, target string) error {
	out, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	encoder, err := zstd.NewWriter(out)
	if err != nil {
		out.Close()
		return err
	}
	tarWriter := tar.NewWriter(encoder)
	walkErr := filepath.WalkDir(sourceDir, func(name string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		rel, err := filepath.Rel(sourceDir, name)
		if err != nil {
			return err
		}
		if rel == "." {
			return nil
		}
		// A link inside the data folder could point anywhere; a backup keeps
		// the data, not a door out of it.
		if entry.Type()&fs.ModeSymlink != 0 {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() && !info.IsDir() {
			return nil
		}
		header, err := tar.FileInfoHeader(info, "")
		if err != nil {
			return err
		}
		header.Name = filepath.ToSlash(rel)
		if err := tarWriter.WriteHeader(header); err != nil {
			return err
		}
		if !info.Mode().IsRegular() {
			return nil
		}
		file, err := os.Open(name)
		if err != nil {
			return err
		}
		_, copyErr := io.Copy(tarWriter, file)
		file.Close()
		return copyErr
	})
	closeErr := tarWriter.Close()
	if closeErr == nil {
		closeErr = encoder.Close()
	}
	if closeErr == nil {
		closeErr = out.Close()
	}
	if walkErr != nil {
		return walkErr
	}
	return closeErr
}

type BackupFile struct {
	Path  string
	Bytes int64
}

// ListBackupFiles returns the archives oldest first, so callers can prune from
// the front.
func ListBackupFiles(dataDir, gameID string) ([]BackupFile, error) {
	dir, err := BackupDir(dataDir, gameID)
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".tar.zst") {
			names = append(names, entry.Name())
		}
	}
	sort.Strings(names)
	out := make([]BackupFile, 0, len(names))
	for _, name := range names {
		path := filepath.Join(dir, name)
		info, err := os.Stat(path)
		if err != nil {
			continue
		}
		out = append(out, BackupFile{Path: path, Bytes: info.Size()})
	}
	return out, nil
}

func PruneBackups(dataDir, gameID string, keep int) ([]string, error) {
	if keep < 1 {
		keep = 1
	}
	archives, err := ListBackupFiles(dataDir, gameID)
	if err != nil {
		return nil, err
	}
	var removed []string
	for len(archives) > keep {
		oldest := archives[0]
		archives = archives[1:]
		if err := os.Remove(oldest.Path); err != nil {
			return removed, err
		}
		removed = append(removed, oldest.Path)
	}
	return removed, nil
}

// ExtractBackup unpacks an archive into a fresh directory next to the data
// folder. Entry names are validated: an archive must not be able to write
// outside the folder it is restored into.
func ExtractBackup(archivePath, targetDir string) error {
	if err := os.MkdirAll(targetDir, 0o755); err != nil {
		return err
	}
	in, err := os.Open(archivePath)
	if err != nil {
		return err
	}
	defer in.Close()
	decoder, err := zstd.NewReader(in)
	if err != nil {
		return err
	}
	defer decoder.Close()
	tarReader := tar.NewReader(decoder)
	for {
		header, err := tarReader.Next()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return errors.New("The backup could not be restored.")
		}
		name := filepath.Clean(header.Name)
		if !filepath.IsLocal(name) || name == "." {
			return errors.New("The backup contains a path that would land outside the data folder, so nothing was restored.")
		}
		destination := filepath.Join(targetDir, name)
		switch header.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(destination, 0o755); err != nil {
				return err
			}
		case tar.TypeReg:
			if err := os.MkdirAll(filepath.Dir(destination), 0o755); err != nil {
				return err
			}
			file, err := os.OpenFile(destination, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
			if err != nil {
				return err
			}
			if _, err := io.Copy(file, io.LimitReader(tarReader, header.Size)); err != nil {
				file.Close()
				return err
			}
			file.Close()
		default:
			return errors.New("The backup contains a link or a special file, so nothing was restored.")
		}
	}
}

// RestoreBackup unpacks beside the data folder, moves the old folder aside,
// then puts the new one in place. The old folder is kept under its
// pre-restore name even when the swap fails: a restore never removes the only
// copy of a world.
func RestoreBackup(archivePath, targetDir string, now func() int64, extract func(archivePath, targetDir string) error) (*string, error) {
	if now == nil {
		now = func() int64 { return time.Now().UnixMilli() }
	}
	if extract == nil {
		extract = ExtractBackup
	}
	stamp := now()
	staging := fmt.Sprintf("%s.restore-%d", targetDir, stamp)
	if err := extract(archivePath, staging); err != nil {
		// The staging folder is Hearth's own temporary copy, not user data.
		_ = os.RemoveAll(staging)
		return nil, err
	}
	previous := fmt.Sprintf("%s.pre-restore-%d", targetDir, stamp)
	moved := false
	if _, err := os.Stat(targetDir); err == nil {
		if err := os.Rename(targetDir, previous); err != nil {
			_ = os.RemoveAll(staging)
			return nil, err
		}
		moved = true
	}
	if err := os.Rename(staging, targetDir); err != nil {
		if moved {
			if _, statErr := os.Stat(targetDir); errors.Is(statErr, os.ErrNotExist) {
				_ = os.Rename(previous, targetDir)
			}
		}
		return nil, fmt.Errorf(
			"The backup was unpacked, but the folders could not be swapped. The old data is at %s and the new data at %s.",
			previous, staging,
		)
	}
	if !moved {
		return nil, nil
	}
	return &previous, nil
}

var backupNamePattern = regexp.MustCompile(`^[A-Za-z0-9._-]+\.tar\.zst$`)

// DeleteBackupFile removes one archive, and only one that lives in this game's
// backup folder.
func DeleteBackupFile(dataDir, gameID, backupPath string) error {
	dir, err := BackupDir(dataDir, gameID)
	if err != nil {
		return err
	}
	name := filepath.Base(backupPath)
	if !backupNamePattern.MatchString(name) {
		return errors.New("That is not a backup file.")
	}
	return os.Remove(filepath.Join(dir, name))
}
