package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// Every member PC updates itself only when VERSION is higher than its own build. A change to the program with the same
// VERSION never reaches the members. RELEASE.sum holds the VERSION and the hash of the program code (the .go files that
// are not tests, go.mod and go.sum). The test fails when the code and the stamp disagree, and the stamp can be written
// again after VERSION changed. A version that is not released yet can take more changes: write the stamp with
// UPDATE_RELEASE_SUM=unreleased.
//
// After a change to the program: raise VERSION, then run
//
//	UPDATE_RELEASE_SUM=1 go test -run TestVersionChangesWithTheCode .
func TestVersionChangesWithTheCode(t *testing.T) {
	version := readTrimmed(t, "VERSION")
	hash := codeHash(t)
	stamp := readTrimmed(t, "RELEASE.sum")
	stampVersion, stampHash, _ := strings.Cut(stamp, " ")

	if update := os.Getenv("UPDATE_RELEASE_SUM"); update != "" {
		if stampVersion == version && stampHash != hash && update != "unreleased" {
			t.Fatalf("The program code changed, but VERSION is still %s. Raise tools/qm-uploader/VERSION first, then write the stamp again. (If %s is not released yet, use UPDATE_RELEASE_SUM=unreleased.)", version, version)
		}

		if err := os.WriteFile("RELEASE.sum", []byte(version+" "+hash+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}

		return
	}

	switch {
	case stampVersion == version && stampHash == hash:
	case stampVersion == version:
		t.Fatalf("The program code changed, but VERSION is still %s, so no member PC would update. Raise tools/qm-uploader/VERSION, then run:\n  UPDATE_RELEASE_SUM=1 go test -run TestVersionChangesWithTheCode .", version)
	default:
		t.Fatalf("VERSION is %s, but RELEASE.sum is for %s. Run:\n  UPDATE_RELEASE_SUM=1 go test -run TestVersionChangesWithTheCode .", version, stampVersion)
	}
}

func readTrimmed(t *testing.T, name string) string {
	t.Helper()

	data, err := os.ReadFile(name)

	if err != nil {
		t.Fatal(err)
	}

	return strings.TrimSpace(string(data))
}

// codeHash covers the files that go into the binary. It ignores the line ending, so a Windows checkout gives the same hash.
func codeHash(t *testing.T) string {
	t.Helper()

	var names []string

	err := filepath.WalkDir(".", func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}

		if entry.IsDir() {
			if entry.Name() == "testdata" {
				return filepath.SkipDir
			}

			return nil
		}

		name := entry.Name()

		if name == "go.mod" || name == "go.sum" || (strings.HasSuffix(name, ".go") && !strings.HasSuffix(name, "_test.go")) {
			names = append(names, filepath.ToSlash(path))
		}

		return nil
	})

	if err != nil {
		t.Fatal(err)
	}

	sort.Strings(names)

	sum := sha256.New()

	for _, name := range names {
		data, err := os.ReadFile(name)

		if err != nil {
			t.Fatal(err)
		}

		sum.Write([]byte(name + "\x00"))
		sum.Write(bytes.ReplaceAll(data, []byte("\r\n"), []byte("\n")))
		sum.Write([]byte{0})
	}

	return hex.EncodeToString(sum.Sum(nil))
}
