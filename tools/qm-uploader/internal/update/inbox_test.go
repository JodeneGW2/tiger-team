package update

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func inboxClient(t *testing.T) string {
	t.Helper()
	client := t.TempDir()
	for _, dir := range []string{
		filepath.Join("Interface", "AddOns"),
		filepath.Join("WTF", "Account", "ONE", "SavedVariables"),
		filepath.Join("WTF", "Account", "TWO", "SavedVariables"),
	} {
		if err := os.MkdirAll(filepath.Join(client, dir), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	return client
}

func TestWriteInboxKeepsTheFixedFilesAndOneAccountFile(t *testing.T) {
	client := inboxClient(t)
	changed, err := WriteInbox(client, "ONE", []byte("TigerTeamInboxDB = {}\n"), Withdrawal{})
	if err != nil || !changed {
		t.Fatalf("first write: %v %v", changed, err)
	}
	changed, err = WriteInbox(client, "ONE", []byte("TigerTeamInboxDB = {}\n"), Withdrawal{})
	if err != nil || changed {
		t.Fatalf("a repeat wrote again: %v %v", changed, err)
	}
	if runtime.GOOS != "windows" {
		path := filepath.Join(client, "WTF", "Account", "ONE", "SavedVariables", InboxName+".lua")
		if err := os.Chmod(path, 0o644); err != nil {
			t.Fatal(err)
		}
		if changed, err := WriteInbox(client, "ONE", []byte("TigerTeamInboxDB = {}\n"), Withdrawal{}); err != nil || !changed {
			t.Fatalf("repair of file access: %v %v", changed, err)
		}
		if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0o600 {
			t.Fatalf("inbox does not have owner-only access: %v %v", info, err)
		}
	}
	if _, err := os.Stat(filepath.Join(client, "WTF", "Account", "TWO", "SavedVariables", InboxName+".lua")); err == nil {
		t.Fatal("another account got a file")
	}
	toc, err := os.ReadFile(filepath.Join(client, "Interface", "AddOns", InboxName, InboxName+".toc"))
	if err != nil || string(toc) != inboxTOC {
		t.Fatalf("manifest %q %v", toc, err)
	}
}

func TestWriteInboxRefusesAnAccountThatIsNotOneFolderName(t *testing.T) {
	client := inboxClient(t)
	for _, account := range []string{"", ".", "..", "../ONE", "ONE/SavedVariables", `ONE\x`} {
		if _, err := WriteInbox(client, account, []byte("x"), Withdrawal{}); !errors.Is(err, ErrUnsafeInbox) {
			t.Fatalf("account %q: %v", account, err)
		}
	}
	if _, err := os.Stat(filepath.Join(client, "Interface", "AddOns", InboxName)); err == nil {
		t.Fatal("a refused call made the inbox folder")
	}
}

func TestWriteInboxNeedsTheFoldersTheGameMade(t *testing.T) {
	client := inboxClient(t)
	if _, err := WriteInbox(client, "MISSING", []byte("x"), Withdrawal{}); err == nil {
		t.Fatal("an account folder that does not exist was made")
	}
	if _, err := os.Stat(filepath.Join(client, "WTF", "Account", "MISSING")); err == nil {
		t.Fatal("the account folder was made")
	}
}

func TestWriteInboxRefusesAFileThatIsNotRegular(t *testing.T) {
	client := inboxClient(t)
	target := filepath.Join(client, "WTF", "Account", "ONE", "SavedVariables", InboxName+".lua")
	if err := os.Mkdir(target, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := WriteInbox(client, "ONE", []byte("x"), Withdrawal{}); !errors.Is(err, ErrUnsafeInbox) {
		t.Fatalf("a folder in the place of the cache: %v", err)
	}
}

func inboxOf(client, account string) string {
	return filepath.Join(client, "WTF", "Account", account, "SavedVariables", InboxName+".lua")
}

func TestClearInboxEmptiesTheCachesExceptTheKeptAccount(t *testing.T) {
	client := inboxClient(t)
	for _, account := range []string{"ONE", "TWO"} {
		putCache(t, client, account, []byte("TigerTeamInboxDB = {payload=\"old\"}\n"))
	}
	if err := os.MkdirAll(filepath.Join(client, "WTF", "Account", "THREE", "SavedVariables"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := ClearInbox(client, "ONE", Withdrawal{}); err != nil {
		t.Fatal(err)
	}
	if kept, err := os.ReadFile(inboxOf(client, "ONE")); err != nil || string(kept) != "TigerTeamInboxDB = {payload=\"old\"}\n" {
		t.Fatalf("the kept account changed: %q %v", kept, err)
	}
	if emptied, err := os.ReadFile(inboxOf(client, "TWO")); err != nil || string(emptied) != emptyInbox {
		t.Fatalf("the other account was not emptied: %q %v", emptied, err)
	}
	if _, err := os.Stat(inboxOf(client, "THREE")); err == nil {
		t.Fatal("an account with no cache got one")
	}
	if _, err := os.Stat(filepath.Join(client, "Interface", "AddOns", InboxName)); err == nil {
		t.Fatal("clearing made the inbox folder")
	}

	// Everything goes with no kept account, and a second call writes nothing.
	if err := ClearInbox(client, "", Withdrawal{}); err != nil {
		t.Fatal(err)
	}
	before, _ := os.Stat(inboxOf(client, "ONE"))
	if err := ClearInbox(client, "", Withdrawal{}); err != nil {
		t.Fatal(err)
	}
	after, _ := os.Stat(inboxOf(client, "ONE"))
	if got, _ := os.ReadFile(inboxOf(client, "ONE")); string(got) != emptyInbox || !before.ModTime().Equal(after.ModTime()) {
		t.Fatalf("clear all: %q", got)
	}
	if err := ClearInbox(filepath.Join(client, "missing"), "", Withdrawal{}); err != nil {
		t.Fatalf("a client with no accounts: %v", err)
	}
}

func TestClearInboxWritesNothingThroughALink(t *testing.T) {
	client := inboxClient(t)
	outside := filepath.Join(t.TempDir(), "outside.lua")
	if err := os.WriteFile(outside, []byte("keep\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, inboxOf(client, "ONE")); err != nil {
		t.Skip("links are not available")
	}
	if err := ClearInbox(client, "", Withdrawal{}); !errors.Is(err, ErrUnsafeInbox) {
		t.Fatalf("a link in the place of the cache: %v", err)
	}
	if got, _ := os.ReadFile(outside); string(got) != "keep\n" {
		t.Fatalf("the file behind the link changed: %q", got)
	}
}

func TestClearInboxWithAnEpochWritesTheWithdrawalAndOnlyWhereACacheIs(t *testing.T) {
	client := inboxClient(t)
	putCache(t, client, "ONE", []byte("TigerTeamInboxDB = {payload=\"private\"}\n"))
	other := filepath.Join(client, "WTF", "Account", "ONE", "SavedVariables", "OtherAddon.lua")
	if err := os.WriteFile(other, []byte("keep\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(client, "WTF", "Account", "TWO", "SavedVariables"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := ClearInbox(client, "", Withdrawal{Epoch: 1234}); err != nil {
		t.Fatal(err)
	}
	want := "TigerTeamInboxDB = {\n  [\"withdrawn_epoch\"] = 1234,\n}\n"
	if got, err := os.ReadFile(inboxOf(client, "ONE")); err != nil || string(got) != want {
		t.Fatalf("the withdrawal: %q %v", got, err)
	}
	if got, _ := os.ReadFile(other); string(got) != "keep\n" {
		t.Fatalf("another file of the account changed: %q", got)
	}
	if _, err := os.Stat(inboxOf(client, "TWO")); err == nil {
		t.Fatal("a withdrawal made a cache where none was")
	}
	// The same epoch writes nothing, and a higher one replaces the marker.
	before, _ := os.Stat(inboxOf(client, "ONE"))
	if err := ClearInbox(client, "", Withdrawal{Epoch: 1234}); err != nil {
		t.Fatal(err)
	}
	after, _ := os.Stat(inboxOf(client, "ONE"))
	if !before.ModTime().Equal(after.ModTime()) {
		t.Fatal("the same withdrawal wrote the file again")
	}
	if err := ClearInbox(client, "", Withdrawal{Epoch: 1300}); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(inboxOf(client, "ONE")); !strings.Contains(string(got), "1300") {
		t.Fatalf("a later withdrawal did not replace the marker: %q", got)
	}
	// With no epoch the cache is plain empty, as before.
	if err := ClearInbox(client, "", Withdrawal{}); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(inboxOf(client, "ONE")); string(got) != emptyInbox {
		t.Fatalf("an empty cache: %q", got)
	}
}

func helperOf(client string) string {
	return filepath.Join(client, "Interface", "AddOns", InboxName, InboxName+".lua")
}

func TestTheHelperHoldsOnlyTheWithdrawalAndNeverLowersIt(t *testing.T) {
	client := inboxClient(t)
	const install = "valid-install-owner"
	if _, err := WriteInbox(client, "ONE", []byte("TigerTeamInboxDB = {}\n"), Withdrawal{}); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(helperOf(client)); string(got) != inboxHelperNote {
		t.Fatalf("a helper with no withdrawal holds data: %q", got)
	}
	record := Withdrawal{Epoch: 900, Installs: map[string]int64{install: 900, AnyInstall: 800, "bad id": 5, "short": 5, "valid-install-zero": 0}}
	if err := ClearInbox(client, "", record); err != nil {
		t.Fatal(err)
	}
	want := inboxHelperNote + InboxWithdrawnGlobal + " = {\n  [\"*\"] = 800,\n  [\"" + install + "\"] = 900,\n}\n"
	if got, _ := os.ReadFile(helperOf(client)); string(got) != want {
		t.Fatalf("the helper:\n%q\nwant\n%q", got, want)
	}
	if info, err := os.Stat(helperOf(client)); err != nil || (runtime.GOOS != "windows" && info.Mode().Perm() != 0o644) {
		t.Fatalf("the helper mode: %v %v", info, err)
	}

	// A later write and a later clear, with less or nothing, keep what was written.
	for name, again := range map[string]Withdrawal{
		"nothing":         {},
		"a lower epoch":   {Epoch: 1, Installs: map[string]int64{install: 1}},
		"another install": {Installs: map[string]int64{"valid-install-sibling": 950}},
	} {
		if _, err := WriteInbox(client, "ONE", []byte("TigerTeamInboxDB = {}\n"), again); err != nil {
			t.Fatal(err)
		}
		got, _ := os.ReadFile(helperOf(client))
		if !strings.Contains(string(got), "[\""+install+"\"] = 900,") || !strings.Contains(string(got), "[\"*\"] = 800,") {
			t.Fatalf("%s lowered the record:\n%s", name, got)
		}
	}
	for _, private := range []string{"payload", "pairing", "QMWO1"} {
		if got, _ := os.ReadFile(helperOf(client)); strings.Contains(string(got), private) {
			t.Fatalf("the helper holds %q", private)
		}
	}
}

func TestClearInboxWritesTheHelperOnlyWhereTheAddonFolderIs(t *testing.T) {
	client := inboxClient(t)
	if err := ClearInbox(client, "", Withdrawal{Epoch: 5, Installs: map[string]int64{"valid-install-owner": 5}}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(client, "Interface", "AddOns", InboxName)); err == nil {
		t.Fatal("a withdrawal made the folder of the inbox add-on")
	}
	outside := filepath.Join(t.TempDir(), "outside.lua")
	if err := os.WriteFile(outside, []byte("keep\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	folder := filepath.Join(client, "Interface", "AddOns", InboxName)
	if err := os.MkdirAll(folder, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, helperOf(client)); err != nil {
		t.Skip("links are not available")
	}
	if err := ClearInbox(client, "", Withdrawal{Installs: map[string]int64{"valid-install-owner": 5}}); !errors.Is(err, ErrUnsafeInbox) {
		t.Fatalf("a link in the place of the helper: %v", err)
	}
	if got, _ := os.ReadFile(outside); string(got) != "keep\n" {
		t.Fatalf("the file behind the link changed: %q", got)
	}
}

func TestClearInboxReportsWhatItCannotReadAndStillMarksTheOtherAccounts(t *testing.T) {
	client := inboxClient(t)
	for _, account := range []string{"ONE", "TWO"} {
		putCache(t, client, account, []byte("TigerTeamInboxDB = {payload=\"old\"}\n"))
	}
	// An account whose cache is a folder is reported, and the other account is marked.
	if err := os.Remove(inboxOf(client, "ONE")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(inboxOf(client, "ONE"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := ClearInbox(client, "", Withdrawal{Epoch: 77}); !errors.Is(err, ErrUnsafeInbox) {
		t.Fatalf("a cache that is a folder: %v", err)
	}
	if got, _ := os.ReadFile(inboxOf(client, "TWO")); !strings.Contains(string(got), "77") {
		t.Fatalf("the other account was not marked: %q", got)
	}

	// An account folder list that cannot be read is an error. A missing one is not.
	broken := t.TempDir()
	if err := os.MkdirAll(filepath.Join(broken, "WTF"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(broken, "WTF", "Account"), []byte("not a folder"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := ClearInbox(broken, "", Withdrawal{Epoch: 1}); err == nil {
		t.Fatal("an account list that is a file was not reported")
	}
	if err := ClearInbox(t.TempDir(), "", Withdrawal{Epoch: 1}); err != nil {
		t.Fatalf("a client with no account folder is not an error: %v", err)
	}
	if os.Geteuid() == 0 || runtime.GOOS == "windows" {
		return
	}
	locked := filepath.Join(client, "WTF", "Account", "TWO", "SavedVariables")
	if err := os.Chmod(locked, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(locked, 0o755) })
	if err := ClearInbox(client, "ONE", Withdrawal{Epoch: 78}); !errors.Is(err, os.ErrPermission) {
		t.Fatalf("a folder that cannot be checked: %v", err)
	}
}
