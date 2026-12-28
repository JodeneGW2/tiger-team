package update

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func slotPath(client string, n int, name string) string {
	return filepath.Join(client, "Interface", "AddOns", SlotName(n), name)
}

func TestWriteSlotsMakesSixLoadOnDemandCouriersWithTheSameBytes(t *testing.T) {
	client := inboxClient(t)
	data := []byte("TigerQuartermasterCalendar = { schema = 1 }\n")
	if err := WriteSlots(client, data); err != nil {
		t.Fatal(err)
	}
	for n := 1; n <= SlotCount; n++ {
		got, _ := os.ReadFile(slotPath(client, n, "Data.lua"))
		toc, _ := os.ReadFile(slotPath(client, n, SlotName(n)+".toc"))
		if string(got) != string(data) || !strings.Contains(string(toc), "## LoadOnDemand: 1") || !strings.Contains(string(toc), "## Dependencies: TigerQuartermaster") ||
			strings.Contains(string(toc), "SavedVariables") {
			t.Fatalf("slot %d: %q %q", n, got, toc)
		}
	}
	if err := ClearSlots(client, []byte("-- cleared\n")); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(slotPath(client, 6, "Data.lua")); string(got) != "-- cleared\n" {
		t.Fatalf("clear: %q", got)
	}
	if err := os.Remove(slotPath(client, 3, SlotName(3)+".toc")); err != nil {
		t.Fatal(err)
	}
	if err := ClearSlots(client, []byte("-- again\n")); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(slotPath(client, 3, SlotName(3)+".toc")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("a clear made a manifest: %v", err)
	}
	if err := ClearSlots(t.TempDir(), []byte("-- cleared\n")); err != nil {
		t.Fatalf("a clear makes no folder and fails on none: %v", err)
	}
}

func TestSlotsRefuseALinkAFileAndAClientWithoutAddOns(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("links need a privilege on Windows")
	}
	if err := WriteSlots(t.TempDir(), []byte("-- data\n")); err == nil {
		t.Fatal("a client with no AddOns folder was written")
	}
	client := inboxClient(t)
	addons, outside := filepath.Join(client, "Interface", "AddOns"), t.TempDir()
	if err := os.Symlink(outside, filepath.Join(addons, SlotName(1))); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(addons, SlotName(2)), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	for name, err := range map[string]error{"write": WriteSlots(client, []byte("-- data\n")), "clear": ClearSlots(client, []byte("-- data\n"))} {
		if !errors.Is(err, ErrUnsafeInbox) {
			t.Fatalf("%s must refuse a link and a file: %v", name, err)
		}
	}
	if entries, _ := os.ReadDir(outside); len(entries) != 0 {
		t.Fatalf("something was written through the link: %v", entries)
	}
	if got, _ := os.ReadFile(slotPath(client, 3, "Data.lua")); string(got) != "-- data\n" {
		t.Fatalf("the other slots are still written: %q", got)
	}
}

func TestReadSlotDataReadsOnlySafeBoundedRegularSlots(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("links need a privilege on Windows")
	}
	client := inboxClient(t)
	if err := WriteSlots(client, []byte("ok\n")); err != nil {
		t.Fatal(err)
	}
	outsideDir, outsideFile := t.TempDir(), filepath.Join(t.TempDir(), "secret.lua")
	if err := os.WriteFile(filepath.Join(outsideDir, "Data.lua"), []byte("linked-dir"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(outsideFile, []byte("linked-file"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(filepath.Join(client, "Interface", "AddOns", SlotName(1))); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideDir, filepath.Join(client, "Interface", "AddOns", SlotName(1))); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(slotPath(client, 2, "Data.lua")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideFile, slotPath(client, 2, "Data.lua")); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(filepath.Join(client, "Interface", "AddOns", SlotName(3))); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(client, "Interface", "AddOns", SlotName(3)), []byte("not-a-dir"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(slotPath(client, 4, "Data.lua"), []byte("oversized-payload"), 0o644); err != nil {
		t.Fatal(err)
	}
	var seen []string
	ReadSlotData(client, 8, func(data []byte) { seen = append(seen, string(data)) })
	if len(seen) != 2 || seen[0] != "ok\n" || seen[1] != "ok\n" {
		t.Fatalf("ReadSlotData saw %q, want only slots 5 and 6", seen)
	}
}

func TestEnsureSlotsCreatesMissingWithoutOverwritingExisting(t *testing.T) {
	client := inboxClient(t)
	if err := EnsureSlots(client, []byte("-- seed\n")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(slotPath(client, 2, "Data.lua"), []byte("-- keep\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(filepath.Join(client, "Interface", "AddOns", SlotName(5))); err != nil {
		t.Fatal(err)
	}
	if err := EnsureSlots(client, []byte("-- placeholder\n")); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(slotPath(client, 2, "Data.lua")); string(got) != "-- keep\n" {
		t.Fatalf("slot 2 was overwritten: %q", got)
	}
	if got, _ := os.ReadFile(slotPath(client, 5, "Data.lua")); string(got) != "-- placeholder\n" {
		t.Fatalf("missing slot 5 was not created: %q", got)
	}
}
