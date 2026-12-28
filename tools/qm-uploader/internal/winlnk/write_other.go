//go:build !windows

package winlnk

import (
	"os"
	"path/filepath"
	"strings"
)

// WriteFile creates the parent folder and writes the shortcut.
func WriteFile(path string, spec Spec) error {
	if spec.RelativePath == "" && filepath.IsAbs(spec.Target) {
		if relative, err := filepath.Rel(filepath.Dir(path), spec.Target); err == nil {
			spec.RelativePath = strings.ReplaceAll(filepath.ToSlash(relative), "/", "\\")
		}
	}
	data, err := spec.MarshalBinary()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	return os.WriteFile(path, data, 0o644)
}
