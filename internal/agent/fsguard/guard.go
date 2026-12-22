// Package fsguard is the one way the agent decides whether a file may be
// touched. A game's data folder and a stack directory hold user-controlled
// names, and a symlink inside one is a plausible accident and a trivial
// escape.
//
// Go's os.Root does the confinement at the operating system level (openat2 on
// Linux), so a symlink that points outside the scope is refused even when the
// game rewrites it between our check and our open. The rules here are the
// request-side half: a name that could mean two things is refused before it
// reaches the disk.
package fsguard

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"strings"

	"golang.org/x/text/unicode/norm"
)

type ForbiddenPathError struct {
	Message string
}

func (e *ForbiddenPathError) Error() string {
	if e.Message == "" {
		return "That path is outside the part of the disk Hearth may touch."
	}
	return e.Message
}

// RPCCode is the JSON-RPC code this failure travels as (wire.RPCForbidden);
// the rpc package maps it without importing this package.
func (e *ForbiddenPathError) RPCCode() int { return -32001 }

func forbidden() error { return &ForbiddenPathError{} }

// ValidateRelPath applies the rules every relative path from a request goes
// through before any join.
func ValidateRelPath(rel string) (string, error) {
	if rel == "" || len(rel) > 4096 {
		return "", forbidden()
	}
	if strings.ContainsRune(rel, 0) || strings.Contains(rel, `\`) {
		return "", forbidden()
	}
	lower := strings.ToLower(rel)
	for _, encoded := range []string{"%2e", "%2f", "%5c"} {
		if strings.Contains(lower, encoded) {
			return "", forbidden()
		}
	}
	if path.IsAbs(rel) || strings.HasPrefix(rel, "/") {
		return "", forbidden()
	}
	// Two spellings of the same name must not pass as two different paths.
	if norm.NFC.String(rel) != rel {
		return "", forbidden()
	}
	segments := strings.Split(rel, "/")
	if len(segments) > 64 {
		return "", forbidden()
	}
	for _, segment := range segments {
		if segment == "" || segment == "." || segment == ".." {
			return "", forbidden()
		}
	}
	return rel, nil
}

// Scope is an opened, confined root. Close it when the request is done.
type Scope struct {
	root *os.Root
	name string
}

// OpenScope opens root for confined operations. The root itself is resolved
// once; nothing below it may leave it afterwards.
func OpenScope(root string) (*Scope, error) {
	resolved, err := evalSymlinks(root)
	if err != nil {
		return nil, &ForbiddenPathError{Message: "That folder is not on this machine."}
	}
	opened, err := os.OpenRoot(resolved)
	if err != nil {
		return nil, &ForbiddenPathError{Message: "That folder is not on this machine."}
	}
	return &Scope{root: opened, name: resolved}, nil
}

func (s *Scope) Close() error { return s.root.Close() }
func (s *Scope) Root() string { return s.name }
func (s *Scope) OS() *os.Root { return s.root }

// Rel cleans the empty-relative spelling and validates everything else.
func (s *Scope) Rel(rel string) (string, error) {
	if rel == "" || rel == "." {
		return ".", nil
	}
	validated, err := ValidateRelPath(rel)
	if err != nil {
		return "", err
	}
	return validated, nil
}

// mapError turns the OS-level refusal of an escaping symlink into the
// documented code, and leaves ordinary not-found/permission errors alone.
func mapError(err error) error {
	if err == nil {
		return nil
	}
	var forbiddenErr *ForbiddenPathError
	if errors.As(err, &forbiddenErr) {
		return err
	}
	// os.Root refuses a symlink that leaves the scope with this text; there is
	// no exported sentinel for it yet (Go 1.27).
	if strings.Contains(err.Error(), "escapes from parent") {
		return forbidden()
	}
	return err
}

func evalSymlinks(path string) (string, error) {
	resolved, err := filepathEvalSymlinks(path)
	if err != nil {
		return "", err
	}
	return resolved, nil
}

// IsNotExist keeps callers from importing io/fs just to classify an error.
func IsNotExist(err error) bool { return errors.Is(err, fs.ErrNotExist) }

func describe(err error) string {
	if errors.Is(err, fs.ErrNotExist) {
		return "There is nothing with that name."
	}
	if errors.Is(err, fs.ErrPermission) {
		return "Hearth is not allowed to read or change that."
	}
	return fmt.Sprintf("%v", err)
}
