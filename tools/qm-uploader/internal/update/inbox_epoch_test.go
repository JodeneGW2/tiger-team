package update

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestInboxWithdrawalKeepsEpochNewerThanItsMarker(t *testing.T) {
	client := inboxClient(t)
	putCache(t, client, "ONE", []byte("TigerTeamInboxDB = {\n  [\"binding_epoch\"] = 50,\n}\n"))

	err := ClearInbox(client, "", Withdrawal{Epoch: 30})
	held, readErr := InboxEpoch(client)
	if err == nil || held != 50 || readErr != nil {
		t.Fatalf("withdrawal error %v, recovered epoch %d with error %v, want a withdrawal error and epoch 50", err, held, readErr)
	}
}

func TestInboxEpochNamesTheHighestEpochOfTheHelperAndTheCaches(t *testing.T) {
	client := inboxClient(t)
	if got, err := InboxEpoch(client); err != nil || got != 0 {
		t.Fatalf("a client with no inbox file names epoch %d, %v; want 0", got, err)
	}
	cache := []byte("TigerTeamInboxDB = {\n  [\"withdrawn_epoch\"] = 10,\n  [\"binding_epoch\"] = 30,\n  [\"pairing_epoch\"] = 20,\n}\n")
	if _, err := WriteInbox(client, "ONE", cache, Withdrawal{Installs: map[string]int64{installX: 25}}); err != nil {
		t.Fatal(err)
	}
	// A value that is not a positive whole number names no epoch.
	putCache(t, client, "TWO", []byte("TigerTeamInboxDB = {\n  [\"binding_epoch\"] = \"40\",\n  [\"pairing_epoch\"] = 1.5,\n  [\"withdrawn_epoch\"] = -5,\n}\n"))
	if got, err := InboxEpoch(client); err != nil || got != 30 {
		t.Fatalf("the inbox names epoch %d, %v; want 30", got, err)
	}
	if err := ClearInbox(client, "", Withdrawal{Scoped: true, Installs: map[string]int64{installY: 40}}); err != nil {
		t.Fatal(err)
	}
	if got, err := InboxEpoch(client); err != nil || got != 40 {
		t.Fatalf("the inbox names epoch %d, %v; want the entry of the helper, 40", got, err)
	}
}

func TestInboxWithdrawalPreservesUnreadableCacheForEpochRecovery(t *testing.T) {
	client := inboxClient(t)
	putCache(t, client, "ONE", []byte("TigerTeamInboxDB = {\n  [\"binding_epoch\"] = 50,\n}\n"))
	path := inboxOf(client, "ONE")
	if err := os.Chmod(path, 0); err != nil {
		t.Fatal(err)
	}
	if _, err := os.ReadFile(path); !errors.Is(err, os.ErrPermission) {
		t.Skip("this process can read a file with mode 000")
	}
	err := ClearInbox(client, "", Withdrawal{Epoch: 30})
	if setModeErr := os.Chmod(path, 0o600); setModeErr != nil {
		t.Fatal(setModeErr)
	}
	held, readErr := InboxEpoch(client)
	if !errors.Is(err, os.ErrPermission) || held != 50 || readErr != nil {
		t.Fatalf("withdrawal error %v, recovered epoch %d with error %v, want permission error and epoch 50", err, held, readErr)
	}
}

func TestInboxEpochRefusesLinkedCacheFolder(t *testing.T) {
	client := inboxClient(t)
	other := inboxClient(t)
	putCache(t, other, "ONE", []byte("TigerTeamInboxDB = {\n  [\"binding_epoch\"] = 50,\n}\n"))
	folder := filepath.Dir(inboxOf(client, "ONE"))
	if err := os.Remove(folder); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Dir(inboxOf(other, "ONE")), folder); err != nil {
		t.Skipf("could not link the test folder: %v", err)
	}
	if held, err := InboxEpoch(client); held != 0 || !errors.Is(err, ErrUnsafeInbox) {
		t.Fatalf("found epoch %d with error %v, want zero and an unsafe-inbox error", held, err)
	}
}

// The caches of a client are read in name order. A cache that cannot be read
// is an error, and it must not hide the epoch of the other caches.
func TestInboxEpochReportsACacheThatItCannotRead(t *testing.T) {
	for _, refusal := range []struct {
		name string
		// refuse makes the cache of one account a file that cannot be read.
		// It reports false when this process can read the file all the same.
		refuse func(t *testing.T, path string) bool
		want   error
	}{
		{
			name: "a folder in the place of the cache",
			refuse: func(t *testing.T, path string) bool {
				if err := os.Remove(path); err != nil {
					t.Fatal(err)
				}
				if err := os.Mkdir(path, 0o755); err != nil {
					t.Fatal(err)
				}
				return true
			},
			want: ErrUnsafeInbox,
		},
		{
			name: "a file that the process cannot read",
			refuse: func(t *testing.T, path string) bool {
				if err := os.Chmod(path, 0); err != nil {
					t.Fatal(err)
				}
				_, err := os.ReadFile(path)
				return errors.Is(err, os.ErrPermission)
			},
			want: os.ErrPermission,
		},
	} {
		for _, unreadable := range []string{"ONE", "TWO"} {
			t.Run(refusal.name+"/"+unreadable, func(t *testing.T) {
				client := inboxClient(t)
				putCache(t, client, "ONE", []byte("TigerTeamInboxDB = {\n  [\"binding_epoch\"] = 30,\n}\n"))
				putCache(t, client, "TWO", []byte("TigerTeamInboxDB = {\n  [\"binding_epoch\"] = 50,\n}\n"))
				if !refusal.refuse(t, inboxOf(client, unreadable)) {
					t.Skip("this process can read a file with mode 000")
				}
				want := int64(50)
				if unreadable == "TWO" {
					want = 30
				}
				if got, err := InboxEpoch(client); !errors.Is(err, refusal.want) || got != want {
					t.Fatalf("epoch %d, %v; want %d and the error of the cache", got, err, want)
				}
			})
		}
	}
}
