package shortcut

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// macOS itself must accept the app and run the program with the words that show a window.
func TestTheUpdateAppOpensOnAMac(t *testing.T) {
	dir := t.TempDir()
	ran := filepath.Join(dir, "ran")
	exe := filepath.Join(dir, "qm installer")

	if err := os.WriteFile(exe, []byte("#!/bin/sh\necho \"$@\" > '"+ran+"'\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	if err := writeMacApp(dir, exe); err != nil {
		t.Fatal(err)
	}

	if out, err := exec.Command("open", "-W", filepath.Join(dir, macAppName)).CombinedOutput(); err != nil {
		t.Fatalf("open: %v %s", err, out)
	}

	if got := strings.TrimSpace(read(t, ran)); got != "update --window" {
		t.Fatalf("the app ran %q", got)
	}
}
