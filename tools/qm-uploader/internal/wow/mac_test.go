package wow

import (
	"errors"
	"path/filepath"
	"strings"
	"testing"
)

func macEnv(volumes string, choose func() (string, error)) Env {
	return Env{GOOS: "darwin", Home: filepath.Join(volumes, "home"), Volumes: volumes, Getenv: func(string) string { return "" }, ChooseFolder: choose}
}

func TestMacSearchesTheDisks(t *testing.T) {
	volumes := t.TempDir()
	mkdir(t, volumes, "Games Disk", "World of Warcraft", "_classic_beta_", "Interface")
	mkdir(t, volumes, "Big", "Games", "World of Warcraft", "_classic_", "WTF")
	write(t, filepath.Join(volumes, "Big", "Games", "World of Warcraft", "_classic_", ".flavor.info"), "Product!STRING:0\nwow_classic\n")

	_, ok, all := Detect(macEnv(volumes, nil))

	if len(all) != 2 || !ok {
		t.Fatalf("ok=%v all=%+v", ok, all)
	}
}

func TestChooseChecksTheFolderWithTheForeverChecks(t *testing.T) {
	root := t.TempDir()
	mkdir(t, root, "World of Warcraft", "_classic_beta_", "Interface")
	mkdir(t, root, "Other", "_retail_", "Interface")

	got, err := Choose(macEnv(root, func() (string, error) { return filepath.Join(root, "World of Warcraft"), nil }))

	if err != nil || got != filepath.Join(root, "World of Warcraft", "_classic_beta_") {
		t.Fatalf("got %q err %v", got, err)
	}

	if _, err := Choose(macEnv(root, func() (string, error) { return filepath.Join(root, "Other"), nil })); err == nil || !strings.Contains(err.Error(), "not the WoW Forever client") {
		t.Fatalf("a retail folder: %v", err)
	}

	if _, err := Choose(macEnv(root, func() (string, error) { return "", errors.New("cancelled") })); err == nil || !strings.Contains(err.Error(), "cancelled") {
		t.Fatalf("a failed chooser: %v", err)
	}

	if _, err := Choose(Env{GOOS: "linux", ChooseFolder: func() (string, error) { return root, nil }}); err == nil {
		t.Fatal("only a Mac has the chooser")
	}
}
