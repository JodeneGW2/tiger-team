package app

import (
	"path/filepath"
	"slices"
	"testing"
)

func TestBackgroundCommandUsesNoWindowAndNoPause(t *testing.T) {
	exe := filepath.Join(t.TempDir(), "qm-installer.exe")
	cmd := backgroundCommand(exe)
	if !slices.Equal(cmd.Args, []string{exe, "run", "--background"}) {
		t.Fatalf("background command arguments: %q", cmd.Args)
	}
	if !cmd.SysProcAttr.HideWindow || cmd.SysProcAttr.CreationFlags != createNoWindow {
		t.Fatalf("background process flags: %+v", cmd.SysProcAttr)
	}
}
