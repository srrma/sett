// Package files is every file operation for a game's data folder or a stack
// directory, expressed relative to one root that was resolved from the
// database. Paths are validated by fsguard before anything touches the disk.
package files

import (
	"archive/tar"
	"compress/gzip"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/srrma/hearth/internal/agent/fsguard"
	"github.com/srrma/hearth/internal/wire"
)

const (
	MaxReadBytes   = 2 * 1024 * 1024
	MaxUploadBytes = 1024 * 1024 * 1024
	stagingName    = ".hearth-tmp"
)

// FileOperationError is a file problem in a sentence the person can act on.
// RPCCode is the JSON-RPC code it travels as; the system's own words never
// leave the machine.
type FileOperationError struct {
	Code    int
	Message string
}

func (e *FileOperationError) Error() string { return e.Message }

// RPCCode is the JSON-RPC code this failure travels as.
func (e *FileOperationError) RPCCode() int { return e.Code }

func opError(rpcCode int, message string) error {
	return &FileOperationError{Code: rpcCode, Message: message}
}

var binaryExtensions = map[string]bool{
	"wld": true, "db": true, "mca": true, "mcr": true, "zip": true, "gz": true,
	"zst": true, "tar": true, "jar": true, "png": true, "jpg": true, "jpeg": true,
	"gif": true, "ico": true, "pdf": true, "class": true, "dat": true, "bin": true,
}

func LooksBinary(name string, sample []byte) bool {
	extension := ""
	if dot := strings.LastIndexByte(name, '.'); dot >= 0 {
		extension = strings.ToLower(name[dot+1:])
	}
	if binaryExtensions[extension] {
		return true
	}
	window := sample
	if len(window) > 8000 {
		window = window[:8000]
	}
	suspicious := 0
	for _, b := range window {
		if b == 0 {
			return true
		}
		if b < 7 || (b > 13 && b < 32) {
			suspicious++
		}
	}
	return len(window) > 0 && float64(suspicious)/float64(len(window)) > 0.1
}

func List(scope *fsguard.Scope, rel string) ([]wire.FileEntry, error) {
	name, err := scope.Rel(rel)
	if err != nil {
		return nil, err
	}
	dir, err := scope.OS().Open(name)
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	entries, err := dir.ReadDir(-1)
	if err != nil {
		return nil, err
	}
	out := make([]wire.FileEntry, 0, len(entries))
	for _, entry := range entries {
		// .hearth-tmp is Hearth's own upload staging: not user content, not shown.
		if entry.Name() == stagingName {
			continue
		}
		item := wire.FileEntry{Name: entry.Name(), Type: "other"}
		if info, err := scope.OS().Lstat(path.Join(name, entry.Name())); err == nil {
			item.Size = info.Size()
			// A clock that went backwards can give a negative time; the page shows 0 then.
			if ms := info.ModTime().UnixMilli(); ms > 0 {
				item.Mtime = ms
			}
			switch {
			case info.Mode()&fs.ModeSymlink != 0:
				item.Type = "symlink"
			case info.IsDir():
				item.Type = "dir"
			case info.Mode().IsRegular():
				item.Type = "file"
			}
		}
		out = append(out, item)
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Type != out[j].Type {
			return out[i].Type == "dir"
		}
		return out[i].Name < out[j].Name
	})
	return out, nil
}

func Read(scope *fsguard.Scope, rel string, maxBytes int64) (wire.FileContent, error) {
	if maxBytes <= 0 {
		maxBytes = MaxReadBytes
	}
	name, err := scope.Rel(rel)
	if err != nil {
		return wire.FileContent{}, err
	}
	file, err := scope.OS().Open(name)
	if err != nil {
		return wire.FileContent{}, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return wire.FileContent{}, err
	}
	if !info.Mode().IsRegular() {
		return wire.FileContent{}, opError(-32000, "That is not a file.")
	}
	wanted := info.Size()
	truncated := false
	if wanted > maxBytes {
		wanted = maxBytes
		truncated = true
	}
	data := make([]byte, wanted)
	read, err := io.ReadFull(file, data)
	if err != nil && err != io.ErrUnexpectedEOF && err != io.EOF {
		return wire.FileContent{}, err
	}
	data = data[:read]
	binary := LooksBinary(path.Base(name), data)
	content := wire.FileContent{
		Path: rel, Truncated: truncated, Binary: binary, Size: info.Size(),
		Encoding: "utf8",
	}
	if binary {
		content.Encoding = "base64"
		content.Content = base64.StdEncoding.EncodeToString(data)
	} else {
		content.Content = string(data)
	}
	return content, nil
}

// Write replaces a file atomically and optionally keeps the last three
// versions as .bak.1 .. .bak.3.
func Write(scope *fsguard.Scope, rel, content string, createBackup bool) (*string, error) {
	name, err := scope.Rel(rel)
	if err != nil {
		return nil, err
	}
	existing, statErr := scope.OS().Lstat(name)
	if statErr == nil && existing.IsDir() {
		return nil, opError(-32000, "A folder with that name is already there.")
	}
	dir := path.Dir(name)
	base := path.Base(name)
	temp := path.Join(dir, fmt.Sprintf(".%s.hearth-tmp-%s", base, randomHex(6)))
	if err := writeSync(scope.OS(), temp, []byte(content), 0o644); err != nil {
		return nil, err
	}
	cleanup := func() { _ = scope.OS().Remove(temp) }
	if createBackup {
		if err := rotateBackups(scope.OS(), name); err != nil {
			cleanup()
			return nil, err
		}
	}
	if err := scope.OS().Rename(temp, name); err != nil {
		cleanup()
		return nil, err
	}
	var backupPath *string
	if createBackup {
		if info, err := scope.OS().Stat(name + ".bak.1"); err == nil && info.Mode().IsRegular() {
			value := rel + ".bak.1"
			backupPath = &value
		}
	}
	return backupPath, nil
}

func writeSync(root *os.Root, name string, data []byte, mode fs.FileMode) error {
	file, err := root.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
	if err != nil {
		return err
	}
	if _, err := file.Write(data); err != nil {
		file.Close()
		_ = root.Remove(name)
		return err
	}
	if err := file.Sync(); err != nil {
		file.Close()
		_ = root.Remove(name)
		return err
	}
	return file.Close()
}

func rotateBackups(root *os.Root, target string) error {
	_ = root.Remove(target + ".bak.3")
	for index := 2; index >= 1; index-- {
		from := fmt.Sprintf("%s.bak.%d", target, index)
		if _, err := root.Lstat(from); err == nil {
			if err := root.Rename(from, fmt.Sprintf("%s.bak.%d", target, index+1)); err != nil {
				return err
			}
		}
	}
	if _, err := root.Lstat(target); err == nil {
		return root.Rename(target, target+".bak.1")
	}
	return nil
}

func Mkdir(scope *fsguard.Scope, rel string) error {
	name, err := scope.Rel(rel)
	if err != nil {
		return err
	}
	return scope.OS().Mkdir(name, 0o755)
}

func Rename(scope *fsguard.Scope, from, to string) error {
	source, err := scope.Rel(from)
	if err != nil {
		return err
	}
	target, err := scope.Rel(to)
	if err != nil {
		return err
	}
	// Renaming over an existing name would replace it without a trace.
	if source != target {
		if _, err := scope.OS().Lstat(target); err == nil {
			return opError(-32003, "Something is already there with that name.")
		}
	}
	return scope.OS().Rename(source, target)
}

// Remove deletes files and empty directories only: the UI never deletes a tree.
func Remove(scope *fsguard.Scope, rel string) error {
	name, err := scope.Rel(rel)
	if err != nil {
		return err
	}
	if name == "." {
		return opError(-32000, "The data folder itself cannot be deleted.")
	}
	return scope.OS().Remove(name)
}

// Upload stages a file under .hearth-tmp and renames it into place, so a
// reader never sees half a file and a temp name that exists already is never
// written through.
func Upload(scope *fsguard.Scope, rel string, source io.Reader, maxBytes int64) (int64, error) {
	if maxBytes <= 0 {
		maxBytes = MaxUploadBytes
	}
	name, err := scope.Rel(rel)
	if err != nil {
		return 0, err
	}
	staging, err := StagingDir(scope)
	if err != nil {
		return 0, err
	}
	temp := path.Join(staging, fmt.Sprintf("%s.%s.part", path.Base(name), randomHex(8)))
	file, err := scope.OS().OpenFile(temp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
	if err != nil {
		return 0, err
	}
	written, copyErr := io.Copy(file, io.LimitReader(source, maxBytes+1))
	closeErr := file.Close()
	if copyErr == nil && written > maxBytes {
		copyErr = opError(-32000, "The file is larger than allowed.")
	}
	if copyErr == nil {
		copyErr = closeErr
	}
	if copyErr != nil {
		_ = scope.OS().Remove(temp)
		return 0, copyErr
	}
	if err := scope.OS().Rename(temp, name); err != nil {
		_ = scope.OS().Remove(temp)
		return 0, err
	}
	return written, nil
}

// StagingDir is <root>/.hearth-tmp, made sure to be a real folder inside the
// scope. The data folder is writable by the game, so a link of that name could
// otherwise send every upload somewhere else on the disk.
func StagingDir(scope *fsguard.Scope) (string, error) {
	info, err := scope.OS().Lstat(stagingName)
	if err == nil {
		if !info.IsDir() {
			return "", &fsguard.ForbiddenPathError{
				Message: ".hearth-tmp is not a folder, so a file cannot be staged there.",
			}
		}
	} else if err := scope.OS().Mkdir(stagingName, 0o700); err != nil {
		return "", err
	}
	return stagingName, nil
}

func Download(scope *fsguard.Scope, rel string) (io.ReadCloser, int64, error) {
	name, err := scope.Rel(rel)
	if err != nil {
		return nil, 0, err
	}
	file, err := scope.OS().Open(name)
	if err != nil {
		return nil, 0, err
	}
	info, err := file.Stat()
	if err != nil {
		file.Close()
		return nil, 0, err
	}
	if !info.Mode().IsRegular() {
		file.Close()
		return nil, 0, opError(-32000, "That is not a file.")
	}
	return file, info.Size(), nil
}

// ZipDir archives a folder as a .tar.gz, written by Hearth itself instead of
// shelling out to tar.
func ZipDir(scope *fsguard.Scope, rel, to string) error {
	source, err := scope.Rel(rel)
	if err != nil {
		return err
	}
	target, err := scope.Rel(to)
	if err != nil {
		return err
	}
	info, err := scope.OS().Stat(source)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return opError(-32000, "Archive a folder, not a file.")
	}
	out, err := scope.OS().OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	cleanup := func() { _ = scope.OS().Remove(target) }
	gzipWriter := gzip.NewWriter(out)
	tarWriter := tar.NewWriter(gzipWriter)
	walkErr := fs.WalkDir(scope.OS().FS(), source, func(name string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		relName, err := relFromRoot(source, name)
		if err != nil {
			return err
		}
		if relName == "." {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if info.Mode()&fs.ModeSymlink != 0 {
			return nil
		}
		header, err := tar.FileInfoHeader(info, "")
		if err != nil {
			return err
		}
		header.Name = relName
		if err := tarWriter.WriteHeader(header); err != nil {
			return err
		}
		if info.Mode().IsRegular() {
			file, err := scope.OS().Open(name)
			if err != nil {
				return err
			}
			_, copyErr := io.Copy(tarWriter, file)
			file.Close()
			return copyErr
		}
		return nil
	})
	closeErr := tarWriter.Close()
	if closeErr == nil {
		closeErr = gzipWriter.Close()
	}
	if closeErr == nil {
		closeErr = out.Close()
	}
	if walkErr != nil || closeErr != nil {
		cleanup()
		if walkErr != nil {
			return walkErr
		}
		return closeErr
	}
	return nil
}

func relFromRoot(root, name string) (string, error) {
	if name == root {
		return ".", nil
	}
	prefix := root + "/"
	if !strings.HasPrefix(name, prefix) {
		return "", &fsguard.ForbiddenPathError{}
	}
	return name[len(prefix):], nil
}

// CleanArchiveName reduces one entry name to the path it would write, or
// returns nil for the archive's own "." entry. A name that is absolute or
// climbs out is refused: the extractor would happily write it outside.
func CleanArchiveName(name string) (*string, error) {
	cleaned := strings.TrimRight(name, "/")
	for strings.HasPrefix(cleaned, "./") {
		cleaned = cleaned[2:]
	}
	if cleaned == "" || cleaned == "." {
		return nil, nil
	}
	if _, err := fsguard.ValidateRelPath(cleaned); err != nil {
		return nil, err
	}
	return &cleaned, nil
}

// ArchiveTypeProblem: only plain files and folders may be unpacked. A link
// entry is followed by the extractor on the next entry, which is how an
// archive writes outside the folder it is unpacked into.
func ArchiveTypeProblem(types []byte) string {
	for _, kind := range types {
		if kind != tar.TypeReg && kind != tar.TypeDir && kind != tar.TypeRegA {
			return "The archive contains a link or a special file, so nothing was unpacked."
		}
	}
	return ""
}

// Unzip unpacks inside the scope, then moves the result in. The extractor
// never writes through a link: every entry is a plain file or folder and the
// merge renames into place.
func Unzip(scope *fsguard.Scope, rel, to string) error {
	source, err := scope.Rel(rel)
	if err != nil {
		return err
	}
	target, err := scope.Rel(to)
	if err != nil {
		return err
	}
	info, err := scope.OS().Stat(target)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return opError(-32000, "Unpack into a folder, not into a file.")
	}
	staging, err := StagingDir(scope)
	if err != nil {
		return err
	}
	work := path.Join(staging, "unzip-"+randomHex(6))
	if err := scope.OS().Mkdir(work, 0o700); err != nil {
		return err
	}
	defer scope.OS().RemoveAll(work)

	archive, err := scope.OS().Open(source)
	if err != nil {
		return err
	}
	defer archive.Close()
	// The checked copy is the unpacked one: the game can rewrite the original.
	copyName := path.Join(work, "archive")
	copied, err := scope.OS().OpenFile(copyName, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(copied, archive); err != nil {
		copied.Close()
		return err
	}
	copied.Close()

	copyFile, err := scope.OS().Open(copyName)
	if err != nil {
		return err
	}
	defer copyFile.Close()
	gzipReader, err := gzip.NewReader(copyFile)
	if err != nil {
		return opError(-32000, "The archive could not be read.")
	}
	defer gzipReader.Close()
	tarReader := tar.NewReader(gzipReader)
	unpacked := path.Join(work, "unpacked")
	if err := scope.OS().Mkdir(unpacked, 0o700); err != nil {
		return err
	}
	count := 0
	for {
		header, err := tarReader.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return opError(-32000, "The archive could not be read.")
		}
		count++
		if count > 20_000 {
			return opError(-32000, "The archive has too many files to unpack here.")
		}
		cleaned, err := CleanArchiveName(header.Name)
		if err != nil {
			return opError(-32000, "The archive contains a path that would land outside the folder, so nothing was unpacked.")
		}
		if cleaned == nil {
			continue
		}
		destination := path.Join(unpacked, *cleaned)
		switch header.Typeflag {
		case tar.TypeDir:
			if err := scope.OS().MkdirAll(destination, 0o755); err != nil {
				return err
			}
		case tar.TypeReg, tar.TypeRegA:
			if err := scope.OS().MkdirAll(path.Dir(destination), 0o755); err != nil {
				return err
			}
			file, err := scope.OS().OpenFile(destination, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
			if err != nil {
				return err
			}
			if _, err := io.Copy(file, io.LimitReader(tarReader, header.Size)); err != nil {
				file.Close()
				return err
			}
			file.Close()
		default:
			return opError(-32000, ArchiveTypeProblem([]byte{header.Typeflag}))
		}
	}
	return mergeInto(scope, unpacked, target)
}

// mergeInto copies a staging tree into a folder without ever writing through a
// symlink that is already there: a link at the destination is removed, never
// followed.
func mergeInto(scope *fsguard.Scope, source, destination string) error {
	dir, err := scope.OS().Open(source)
	if err != nil {
		return err
	}
	entries, err := dir.ReadDir(-1)
	dir.Close()
	if err != nil {
		return err
	}
	for _, entry := range entries {
		from := path.Join(source, entry.Name())
		to := path.Join(destination, entry.Name())
		fromInfo, err := scope.OS().Lstat(from)
		if err != nil {
			return err
		}
		toInfo, statErr := scope.OS().Lstat(to)
		if statErr == nil && toInfo.Mode()&fs.ModeSymlink != 0 {
			if err := scope.OS().Remove(to); err != nil {
				return err
			}
			toInfo = nil
		}
		if fromInfo.IsDir() {
			if toInfo != nil && toInfo.IsDir() {
				if err := mergeInto(scope, from, to); err != nil {
					return err
				}
				if err := scope.OS().Remove(from); err != nil {
					return err
				}
				continue
			}
			if toInfo != nil {
				if err := scope.OS().Remove(to); err != nil {
					return err
				}
			}
			if err := scope.OS().Rename(from, to); err != nil {
				return err
			}
			continue
		}
		if toInfo != nil && toInfo.IsDir() {
			return opError(-32000, fmt.Sprintf("%q is a folder, so the archive was not unpacked over it.", entry.Name()))
		}
		if err := scope.OS().Rename(from, to); err != nil {
			return err
		}
	}
	return nil
}

func randomHex(size int) string {
	buf := make([]byte, size)
	if _, err := rand.Read(buf); err != nil {
		panic(err)
	}
	return hex.EncodeToString(buf)
}

// ValidUTF8Text is a small helper for callers that need to decide whether a
// byte slice may travel as JSON text.
func ValidUTF8Text(data []byte) bool { return utf8.Valid(data) }
