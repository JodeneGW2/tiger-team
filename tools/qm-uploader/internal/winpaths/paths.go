// Package winpaths resolves per-user Windows folders.
package winpaths

import (
	"os"
	"path/filepath"
)

type Folder uint8

const (
	Desktop Folder = iota
	Programs
	Startup
)

// Resolve uses the shell path first so folder redirection still works.
func Resolve(folder Folder, home string, getenv func(string) string) string {
	if path := knownFolder(folder); path != "" {
		return path
	}
	return fallback(folder, home, getenv)
}

func fallback(folder Folder, home string, getenv func(string) string) string {
	if getenv == nil {
		getenv = os.Getenv
	}
	if profile := getenv("USERPROFILE"); profile != "" {
		home = profile
	}
	if folder == Desktop {
		if home == "" {
			return ""
		}
		return filepath.Join(home, "Desktop")
	}
	base := getenv("APPDATA")
	if base == "" {
		if home == "" {
			return ""
		}
		base = filepath.Join(home, "AppData", "Roaming")
	}
	programs := filepath.Join(base, "Microsoft", "Windows", "Start Menu", "Programs")
	switch folder {
	case Programs:
		return programs
	case Startup:
		return filepath.Join(programs, "Startup")
	default:
		return ""
	}
}
