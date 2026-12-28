package update

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// Newer is true when latest is a higher dotted version than current.
// A version that is not dotted numbers (such as "dev") is never newer or older.
func Newer(latest, current string) bool {
	l, lok := parseVersion(latest)
	c, cok := parseVersion(current)

	if !lok || !cok {
		return false
	}

	for i := 0; i < max(len(l), len(c)); i++ {
		var a, b int

		if i < len(l) {
			a = l[i]
		}

		if i < len(c) {
			b = c[i]
		}

		if a != b {
			return a > b
		}
	}

	return false
}

func parseVersion(v string) ([]int, bool) {
	v = strings.TrimPrefix(strings.TrimSpace(v), "v")

	if v == "" {
		return nil, false
	}

	var out []int

	for _, part := range strings.Split(v, ".") {
		n, err := strconv.Atoi(part)

		if err != nil || n < 0 {
			return nil, false
		}

		out = append(out, n)
	}

	return out, true
}

// OldPath is where the previous binary waits for deletion.
func OldPath(exe string) string { return exe + ".old" }

// CleanupOld deletes the leftover of an earlier update. On Windows the running
// program cannot delete itself, so the next start does it.
func CleanupOld(exe string) { _ = os.Remove(OldPath(exe)) }

// ReplaceBinary writes data next to exe, moves the running file to `.old`, and
// moves the new file into place. When the second move fails, the first is undone. When
// that fails too, the error names the path that still holds the old program.
func ReplaceBinary(exe string, data []byte) error {
	return replaceBinary(exe, data, os.Rename)
}

// replaceBinary takes the rename, so a test can make the install and the restore fail.
func replaceBinary(exe string, data []byte, rename func(from, to string) error) error {
	if len(data) == 0 {
		return errors.New("the new program is empty")
	}

	info, err := os.Stat(exe)

	if err != nil {
		return err
	}

	next := exe + ".new"
	old := OldPath(exe)

	_ = os.Remove(next)

	if err := os.WriteFile(next, data, info.Mode().Perm()|0o100); err != nil {
		_ = os.Remove(next)

		return fmt.Errorf("the new program cannot be written: %w", err)
	}

	if err := os.Chmod(next, info.Mode().Perm()|0o100); err != nil && filepath.Ext(exe) != ".exe" {
		_ = os.Remove(next)

		return err
	}

	_ = os.Remove(old)

	if err := rename(exe, old); err != nil {
		_ = os.Remove(next)

		return fmt.Errorf("the running program cannot move: %w", err)
	}

	if err := rename(next, exe); err != nil {
		_ = os.Remove(next)

		if restoreErr := rename(old, exe); restoreErr != nil {
			return fmt.Errorf("the new program cannot move into place: %w; the old program cannot be restored and is at %s: %w", err, old, restoreErr)
		}

		return fmt.Errorf("the new program cannot move into place: %w", err)
	}

	return nil
}
