package update

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestReplaceBinaryReportsTheBackupWhenTheRestoreFailsToo(t *testing.T) {
	exe := filepath.Join(t.TempDir(), "qm-uploader")
	if err := os.WriteFile(exe, []byte("old program"), 0o755); err != nil {
		t.Fatal(err)
	}
	install, restore := errors.New("install blocked"), errors.New("restore blocked")

	err := replaceBinary(exe, []byte("new program"), func(from, to string) error {
		switch from {
		case exe + ".new":
			return install
		case OldPath(exe):
			return restore
		}
		return os.Rename(from, to)
	})

	if !errors.Is(err, install) || !errors.Is(err, restore) || !strings.Contains(err.Error(), OldPath(exe)) {
		t.Fatalf("want both failures and the backup path, got %v", err)
	}
	if got := read(t, OldPath(exe)); got != "old program" {
		t.Fatalf("backup holds %q", got)
	}
}
