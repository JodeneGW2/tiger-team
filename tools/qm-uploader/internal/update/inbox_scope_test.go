package update

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestInboxWritesPreserveAnUnreadableHelper(t *testing.T) {
	client := inboxClient(t)
	original := Withdrawal{Scoped: true, Installs: map[string]int64{installX: 10}}
	if _, err := WriteInbox(client, "ONE", cacheOf(installZ), original); err != nil {
		t.Fatal(err)
	}
	path := helperOf(client)
	if err := os.Chmod(path, 0); err != nil {
		t.Fatal(err)
	}
	if _, err := os.ReadFile(path); !errors.Is(err, os.ErrPermission) {
		t.Skip("this process can read a file with mode 000")
	}
	next := Withdrawal{Scoped: true, Installs: map[string]int64{installY: 20}}
	if _, err := WriteInbox(client, "ONE", cacheOf(installY), next); !errors.Is(err, os.ErrPermission) {
		t.Fatalf("write accepted an unreadable helper: %v", err)
	}
	if err := ClearInbox(client, "", next); !errors.Is(err, os.ErrPermission) {
		t.Fatalf("clear accepted an unreadable helper: %v", err)
	}
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := ClearInbox(client, "", next); err != nil {
		t.Fatal(err)
	}
	record, err := helperRecord(path)
	if err != nil || record[installX] != 10 || record[installY] != 20 {
		t.Fatalf("the retry lost a withdrawal: %v, %v", record, err)
	}
}

func TestClearInboxReportsAnUnreadableAccountCache(t *testing.T) {
	client := inboxClient(t)
	putCache(t, client, "ONE", cacheOf(installX))
	path := inboxOf(client, "ONE")
	if err := os.Chmod(path, 0); err != nil {
		t.Fatal(err)
	}
	if _, err := os.ReadFile(path); !errors.Is(err, os.ErrPermission) {
		t.Skip("this process can read a file with mode 000")
	}
	withdrawal := Withdrawal{Scoped: true, Bound: installX}
	if err := ClearInbox(client, "", withdrawal); !errors.Is(err, os.ErrPermission) {
		t.Fatalf("clear accepted an unreadable account cache: %v", err)
	}
	if err := os.Chmod(path, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := ClearInbox(client, "", withdrawal); err != nil {
		t.Fatal(err)
	}
	if got := readCache(t, client, "ONE"); got != emptyInbox {
		t.Fatalf("the retry left the old account cache: %q", got)
	}
}

const (
	installX = "valid-install-xxxx"
	installY = "valid-install-yyyy"
	installZ = "valid-install-zzzz"
)

// cacheOf is the cache of one account that holds a document of one install.
func cacheOf(install string) []byte {
	return []byte("TigerTeamInboxDB = {\n  [\"payload\"] = \"QMWO1~S~" + install + "~ab~0~0\\nEND\\n\",\n}\n")
}

func putCache(t *testing.T, client, account string, data []byte) {
	t.Helper()
	folder := filepath.Join(client, "WTF", "Account", account, "SavedVariables")
	if err := os.MkdirAll(folder, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(folder, InboxName+".lua"), data, 0o600); err != nil {
		t.Fatal(err)
	}
}

func readCache(t *testing.T, client, account string) string {
	t.Helper()
	got, err := os.ReadFile(inboxOf(client, account))
	if err != nil {
		t.Fatal(err)
	}
	return string(got)
}

// blocked runs fn while another installer holds the lock of the client, waits
// until fn has had the time to read what it reads before the lock, then lets
// the other installer change the client and release the lock.
func blocked(t *testing.T, client string, fn func() error, meanwhile func()) {
	t.Helper()
	release, err := lockClient(filepath.Join(client, "Interface"))
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- fn() }()
	time.Sleep(300 * time.Millisecond)
	select {
	case err := <-done:
		release()
		t.Fatalf("the call did not wait for the lock of the client: %v", err)
	default:
	}
	meanwhile()
	release()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("the call did not finish after the lock was free")
	}
}

func TestWriteInboxMergesTheHelperOfAnotherInstallerUnderTheClientLock(t *testing.T) {
	client := inboxClient(t)
	if _, err := WriteInbox(client, "ONE", []byte("TigerTeamInboxDB = {}\n"), Withdrawal{}); err != nil {
		t.Fatal(err)
	}
	blocked(t, client, func() error {
		_, err := WriteInbox(client, "ONE", cacheOf(installX), Withdrawal{Installs: map[string]int64{installX: 10}})
		return err
	}, func() {
		// An independent configuration of the same client withdrew another install
		// while the first call waited.
		other, err := inboxHelper(helperOf(client), Withdrawal{Installs: map[string]int64{installY: 20}})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(helperOf(client), other, 0o644); err != nil {
			t.Fatal(err)
		}
	})
	record, err := helperRecord(helperOf(client))
	if err != nil {
		t.Fatal(err)
	}
	if record[installX] != 10 || record[installY] != 20 {
		t.Fatalf("a write lost the entry of another configuration: %v", record)
	}
}

func TestClearInboxMergesTheHelperOfAnotherInstallerUnderTheClientLock(t *testing.T) {
	client := inboxClient(t)
	if _, err := WriteInbox(client, "ONE", []byte("TigerTeamInboxDB = {}\n"), Withdrawal{}); err != nil {
		t.Fatal(err)
	}
	blocked(t, client, func() error {
		return ClearInbox(client, "", Withdrawal{Scoped: true, Installs: map[string]int64{installX: 10}})
	}, func() {
		other, err := inboxHelper(helperOf(client), Withdrawal{Installs: map[string]int64{installY: 20}})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(helperOf(client), other, 0o644); err != nil {
			t.Fatal(err)
		}
	})
	record, err := helperRecord(helperOf(client))
	if err != nil {
		t.Fatal(err)
	}
	if record[installX] != 10 || record[installY] != 20 {
		t.Fatalf("a withdrawal lost the entry of another configuration: %v", record)
	}
}

func TestClearInboxChoosesTheCachesAgainUnderTheClientLock(t *testing.T) {
	client := inboxClient(t)
	putCache(t, client, "ONE", cacheOf(installX))
	putCache(t, client, "TWO", cacheOf(installX))
	withdrawal := Withdrawal{Scoped: true, Installs: map[string]int64{installX: 10}}
	foreign := cacheOf(installY)
	blocked(t, client, func() error { return ClearInbox(client, "", withdrawal) }, func() {
		// The other installer publishes its own document into the second account
		// after the first read of the withdrawal, and before its write.
		if err := os.WriteFile(inboxOf(client, "TWO"), foreign, 0o600); err != nil {
			t.Fatal(err)
		}
	})
	if got := readCache(t, client, "TWO"); got != string(foreign) {
		t.Fatalf("a withdrawal of one install wrote over the document of another: %q", got)
	}
	if got := readCache(t, client, "ONE"); !strings.Contains(got, `["withdrawn_epoch"] = 10`) || strings.Contains(got, "QMWO1") {
		t.Fatalf("the cache of the ended install is not withdrawn: %q", got)
	}
}

func TestANamedWithdrawalChangesOnlyTheCachesOfThatInstall(t *testing.T) {
	client := inboxClient(t)
	putCache(t, client, "ONE", cacheOf(installX))
	putCache(t, client, "TWO", cacheOf(installY))
	putCache(t, client, "THREE", []byte("TigerTeamInboxDB = {}\n"))
	putCache(t, client, "FOUR", []byte("TigerTeamInboxDB = {\n  [\"withdrawn_epoch\"] = 5,\n}\n"))
	putCache(t, client, "FIVE", []byte("not lua at all {{{"))
	// A cache of another install that is only pairing text is another install too.
	putCache(t, client, "SIX", []byte("TigerTeamInboxDB = {\n  [\"pairing\"] = \"QMWO1~B~"+installZ+"~ab\\n\",\n}\n"))
	before := map[string]string{}
	for _, account := range []string{"TWO", "THREE", "FOUR", "FIVE", "SIX"} {
		before[account] = readCache(t, client, account)
	}
	if _, err := WriteInbox(client, "ONE", []byte("TigerTeamInboxDB = {}\n"), Withdrawal{}); err != nil {
		t.Fatal(err)
	}
	putCache(t, client, "ONE", cacheOf(installX))

	if err := ClearInbox(client, "", Withdrawal{Scoped: true, Installs: map[string]int64{installX: 77}}); err != nil {
		t.Fatal(err)
	}
	if got := readCache(t, client, "ONE"); !strings.Contains(got, `["withdrawn_epoch"] = 77`) {
		t.Fatalf("the cache of the ended install: %q", got)
	}
	for account, text := range before {
		if got := readCache(t, client, account); got != text {
			t.Fatalf("a named withdrawal changed the cache of account %s: %q was %q", account, got, text)
		}
	}
	if record, err := helperRecord(helperOf(client)); err != nil || len(record) != 1 || record[installX] != 77 {
		t.Fatalf("the helper must name the ended install only: %v", record)
	}
}

func TestTheBoundInstallIsEmptiedInOtherAccountsWithNoMarker(t *testing.T) {
	client := inboxClient(t)
	putCache(t, client, "ONE", cacheOf(installX))
	putCache(t, client, "TWO", cacheOf(installX))
	putCache(t, client, "THREE", cacheOf(installY))
	if err := ClearInbox(client, "ONE", Withdrawal{Scoped: true, Bound: installX}); err != nil {
		t.Fatal(err)
	}
	if got := readCache(t, client, "ONE"); got != string(cacheOf(installX)) {
		t.Fatalf("the kept account changed: %q", got)
	}
	if got := readCache(t, client, "TWO"); got != emptyInbox {
		t.Fatalf("a copy of the bound install stayed: %q", got)
	}
	if got := readCache(t, client, "THREE"); got != string(cacheOf(installY)) {
		t.Fatalf("the cache of another install changed: %q", got)
	}
	if _, err := os.Stat(helperOf(client)); err == nil {
		t.Fatal("clearing a copy made a helper with no withdrawal")
	}
}

func TestAnUnscopedWithdrawalStillMarksEveryCache(t *testing.T) {
	client := inboxClient(t)
	putCache(t, client, "ONE", cacheOf(installY))
	if err := ClearInbox(client, "", Withdrawal{Epoch: 9, Installs: map[string]int64{AnyInstall: 9}}); err != nil {
		t.Fatal(err)
	}
	if got := readCache(t, client, "ONE"); !strings.Contains(got, `["withdrawn_epoch"] = 9`) || strings.Contains(got, "QMWO1") {
		t.Fatalf("a withdrawal that names no install must reach every cache: %q", got)
	}
}
