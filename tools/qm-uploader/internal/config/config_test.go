package config

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestConfigFilesArePrivate(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("file modes do not apply on Windows")
	}

	s, err := Open(filepath.Join(t.TempDir(), "qm"))
	if err != nil {
		t.Fatal(err)
	}

	if err := s.SaveConfig(Config{Token: "secret-token", Member: "Alder"}); err != nil {
		t.Fatal(err)
	}

	if err := s.UpdateState(func(st *State) { st.Acked["x"] = 3 }); err != nil {
		t.Fatal(err)
	}

	s.NewLog().Printf("hello")

	for _, name := range []string{"config.json", "state.json", "uploader.log"} {
		info, err := os.Stat(filepath.Join(s.Dir, name))
		if err != nil {
			t.Fatal(err)
		}

		if info.Mode().Perm() != 0o600 {
			t.Errorf("%s has mode %v", name, info.Mode().Perm())
		}
	}

	info, _ := os.Stat(s.Dir)

	if info.Mode().Perm() != 0o700 {
		t.Errorf("folder has mode %v", info.Mode().Perm())
	}
}

func TestLoadConfigNotLinked(t *testing.T) {
	s, _ := Open(t.TempDir())

	if _, err := s.LoadConfig(); !errors.Is(err, ErrNotLinked) {
		t.Fatalf("got %v", err)
	}

	_ = s.SaveConfig(Config{Member: "x"}) // no token

	if _, err := s.LoadConfig(); !errors.Is(err, ErrNotLinked) {
		t.Fatalf("a config with no token is not linked: %v", err)
	}
}

func TestStateRoundTripAndDamagedFile(t *testing.T) {
	s, _ := Open(t.TempDir())
	_ = s.UpdateState(func(st *State) { st.Acked["a"] = 7; st.LastError = "boom" })

	st := s.LoadState()

	if st.Acked["a"] != 7 || st.LastError != "boom" {
		t.Fatalf("got %+v", st)
	}

	_ = os.WriteFile(filepath.Join(s.Dir, "state.json"), []byte("{broken"), 0o600)

	if got := s.LoadState(); got.Acked == nil {
		t.Fatal("a damaged state must give an empty state with a map")
	}
}

func TestLogRotates(t *testing.T) {
	s, _ := Open(t.TempDir())
	l := s.NewLog()
	line := strings.Repeat("x", 1000)

	for i := 0; i < 300; i++ {
		l.Printf("%s", line)
	}

	if _, err := os.Stat(filepath.Join(s.Dir, "uploader.log.1")); err != nil {
		t.Fatalf("log did not rotate: %v", err)
	}

	info, _ := os.Stat(filepath.Join(s.Dir, "uploader.log"))

	if info.Size() > 2*maxLogBytes {
		t.Fatalf("log is %d bytes", info.Size())
	}
}

func TestWriteFileAtomicKeepsOldFileOnFailure(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "Data.lua")

	if err := WriteFileAtomic(target, []byte("old"), 0o644); err != nil {
		t.Fatal(err)
	}

	// A folder where the target file should go makes the final rename fail.
	bad := filepath.Join(dir, "dir")
	_ = os.Mkdir(bad, 0o755)
	_ = os.WriteFile(filepath.Join(bad, "keep"), []byte("x"), 0o644)

	if err := WriteFileAtomic(bad, []byte("new"), 0o644); err == nil {
		t.Fatal("rename over a folder must fail")
	}

	left, _ := filepath.Glob(filepath.Join(dir, ".*tmp*"))

	if len(left) != 0 {
		t.Fatalf("temporary files left: %v", left)
	}

	if data, _ := os.ReadFile(target); string(data) != "old" {
		t.Fatalf("old file changed: %q", data)
	}
}

func TestInstallerConfigKeepsTheKeyPrivateAndDeletes(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "TigerQuartermaster")
	s := &Store{Dir: dir}

	if _, err := s.LoadInstaller(); !errors.Is(err, ErrNoKey) {
		t.Fatalf("no file: %v", err)
	}

	if err := s.SaveInstaller(InstallerConfig{UpdateKey: strings.Repeat("a", 64), InstallName: "PC", WoWPath: "/wow"}); err != nil {
		t.Fatal(err)
	}

	if runtime.GOOS != "windows" {
		if info, _ := os.Stat(filepath.Join(dir, "installer.json")); info.Mode().Perm() != 0o600 {
			t.Fatalf("file mode %v", info.Mode().Perm())
		}

		if info, _ := os.Stat(dir); info.Mode().Perm() != 0o700 {
			t.Fatalf("folder mode %v", info.Mode().Perm())
		}
	}

	got, err := s.LoadInstaller()

	if err != nil || got.UpdateKey != strings.Repeat("a", 64) || got.WoWPath != "/wow" {
		t.Fatalf("%+v %v", got, err)
	}

	if _, err := s.LoadConfig(); !errors.Is(err, ErrNotLinked) {
		t.Fatalf("the uploader config is a different file: %v", err)
	}

	if err := s.DeleteInstaller(); err != nil {
		t.Fatal(err)
	}

	if err := s.DeleteInstaller(); err != nil {
		t.Fatalf("a second delete: %v", err)
	}

	if _, err := s.LoadInstaller(); !errors.Is(err, ErrNoKey) {
		t.Fatalf("after delete: %v", err)
	}
}
