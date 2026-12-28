package installer

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/lua"
	"tigerteam.gg/qm-uploader/internal/update"
)

// heldEpoch is the epoch of a binding that was made when the clock of the PC
// stood higher than it stands now. The installer reads the clock of the system
// when it recovers a lost state. A fixed number would be below that clock one
// day, and the test would then prove nothing.
func heldEpoch() int64 {
	return time.Now().Add(time.Hour).Unix()
}

// heldCache is the cache of the bound account as the game saved it while the
// clock stood higher. It holds the orders of the binding, and with an epoch it
// names the epoch of the binding. Without an epoch it is a cache from before
// the installer wrote the epoch of a binding into it.
func heldCache(t *testing.T, bindingID string, epoch int64) string {
	t.Helper()
	cache := map[string]any{"payload": "QMWO1~S~valid-install-owner~" + bindingID + "~0~0\nEND\n"}
	if epoch > 0 {
		cache["binding_epoch"] = epoch
	}
	data, err := lua.Marshal(update.InboxGlobal, cache)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

// heldHelper is the helper file after a binding of the install ended while the
// clock stood higher.
func heldHelper(epoch int64) string {
	return fmt.Sprintf("%s = {\n  [\"valid-install-owner\"] = %d,\n}\n", update.InboxWithdrawnGlobal, epoch)
}

// putFolderInPlaceOfCache puts a folder where the cache of an account is. The
// installer refuses it as an inbox file, and it cannot read an epoch from it.
func putFolderInPlaceOfCache(t *testing.T, path string) {
	t.Helper()
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0o755); err != nil {
		t.Fatal(err)
	}
}

// inboxEpoch is the highest epoch that a cache names.
func inboxEpoch(t *testing.T, path string) int64 {
	t.Helper()
	var epoch int64
	for _, name := range []string{"withdrawn_epoch", "binding_epoch", "pairing_epoch"} {
		if held, ok := inboxNumber(t, path, name); ok {
			epoch = max(epoch, held)
		}
	}
	return epoch
}

// requireNextBindingAbove starts the next binding of the state and checks that
// its epoch is above the epoch that the game holds. The addon refuses a pairing
// with an epoch that is not above the one that it holds.
func requireNextBindingAbove(t *testing.T, state *config.OrdersState, held int64, now time.Time) {
	t.Helper()
	next := &config.Binding{}
	startBinding(state, next, now)
	if next.Epoch <= held {
		t.Fatalf("the next binding has epoch %d, and the game holds %d", next.Epoch, held)
	}
}

func TestWithdrawalRaisesSavedFloorWhenCleanupFindsANewerEpoch(t *testing.T) {
	for _, tc := range []struct {
		name       string
		unreadable bool
		wantErr    error
	}{
		{name: "all caches readable"},
		{name: "another cache unreadable", unreadable: true, wantErr: update.ErrUnsafeInbox},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := newAutoPass(t, "Alder")
			p.save("owner", "valid-install-owner", "Alder")
			p.settle()
			bindingID := bindingOf(t, p.i).BindingID
			held := heldEpoch()

			// The first recovery scan saved a lower floor before this cache became readable.
			state := config.NewOrdersState(keyID(testKey))
			state.Suspended = true
			state.Withdrawn, state.EpochFloor = held-1, held-1
			state.Ended = map[string]int64{update.AnyInstall: held - 1}
			if err := p.i.Store.SaveOrdersState(state); err != nil {
				t.Fatal(err)
			}
			writeTestFile(t, p.inbox("owner"), heldCache(t, bindingID, held))

			if tc.unreadable {
				putFolderInPlaceOfCache(t, p.inbox("sibling"))
			}
			_, err := p.i.withdrawOrders(p.clients, p.now)
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("withdrawal error %v, want %v", err, tc.wantErr)
			}
			requireWithdrawnMarker(t, p.inbox("owner"), held, "after cleanup found a newer cache")
			requireHelperWithdraws(t, p.clients[0], update.AnyInstall, held, "after cleanup found a newer cache")
			saved := orderState(t, p.i)
			if saved.EpochFloor != held || saved.Withdrawn != held {
				t.Fatalf("saved floor %d and withdrawal %d, want %d", saved.EpochFloor, saved.Withdrawn, held)
			}
			requireNextBindingAbove(t, &saved, held, p.now)
		})
	}
}

// The private work order state of a PC can be lost, and the clock of the PC can
// have gone back after the last binding. The game still holds the epoch of that
// binding: it drops nothing for a withdrawal below it, and it refuses a pairing
// with an epoch that is not above it. The inbox files of the PC are the evidence
// of the epoch. Forget ends the import at that epoch or above, and the next
// binding is above it.
func TestForgetAfterALostStateEndsAtTheEpochThatTheInboxFilesName(t *testing.T) {
	for _, tc := range []struct {
		name string
		// cache and helper tell that the file names the held epoch. lower
		// names the file that names an epoch below the held epoch.
		cache, helper bool
		lower         string
	}{
		{name: "the cache of the bound account", cache: true},
		{name: "the helper file", helper: true},
		{name: "the cache above a lower entry of the helper", cache: true, helper: true, lower: "helper"},
		{name: "the helper above a lower epoch of the cache", cache: true, helper: true, lower: "cache"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := newAutoPass(t, "Alder")
			front := newFrontServer(t, p.s)
			front.use(p.i)
			p.i.Control = testControl(t)
			p.save("owner", "valid-install-owner", "Alder")
			p.settle()
			client := p.clients[0]

			// The clock went back after the binding. Only the inbox files
			// still name the epoch that the game holds.
			held := heldEpoch()
			cacheEpoch, helperEpoch := int64(0), int64(0)
			if tc.cache {
				cacheEpoch = held
			}
			if tc.helper {
				helperEpoch = held
			}
			switch tc.lower {
			case "cache":
				cacheEpoch -= 60
			case "helper":
				helperEpoch -= 60
			}
			writeTestFile(t, p.inbox("owner"), heldCache(t, bindingOf(t, p.i).BindingID, cacheEpoch))
			if helperEpoch > 0 {
				writeTestFile(t, filepath.Join(inboxFolderOf(client), update.InboxName+".lua"), heldHelper(helperEpoch))
			}
			if record := helperWithdrawals(t, client); helperEpoch == 0 && len(record) != 0 {
				t.Fatalf("the helper names %v, so the cache is not the only file that names the epoch", record)
			}
			if err := p.i.Store.DeleteOrdersState(); err != nil {
				t.Fatal(err)
			}

			if err := p.i.Forget(context.Background()); err != nil {
				t.Fatal(err)
			}
			why := "after forget with a clock that went back"
			requireFloorOnly(t, p.i.Store, held)
			requireWithdrawnMarker(t, p.inbox("owner"), held, why)
			requireHelperWithdraws(t, client, update.AnyInstall, held, why)

			// The clock is still back when the member installs again.
			state, err := p.i.ordersStateFor(otherKey, time.Now())
			if err != nil {
				t.Fatal(err)
			}
			requireNextBindingAbove(t, &state, held, time.Now())
		})
	}
}

// A replacement key reads the same evidence. The installer reads it before the
// caches of the old key go, because the caches are the evidence. The old import
// ends at the held epoch or above, and the state of the new key is active.
func TestInstallWithdrawsFromTheEpochThatTheInboxFilesNameAfterOrderStateLoss(t *testing.T) {
	p := newAutoPass(t, "Alder")
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	p.requirePayload("before the old order state is lost")
	oldClient := p.clients[0]
	held := heldEpoch()
	writeTestFile(t, p.inbox("owner"), heldCache(t, bindingOf(t, p.i).BindingID, held))
	if err := p.i.Store.DeleteOrdersState(); err != nil {
		t.Fatal(err)
	}

	// The new install selects another WoW folder.
	p.i.WoWPath = realTempDir(t)
	newClient := addClient(t, p.i.WoWPath)
	if err := p.i.keep(otherKey, []string{newClient}); err != nil {
		t.Fatal(err)
	}
	why := "after a replacement key with a clock that went back"
	requireWithdrawnMarker(t, p.inbox("owner"), held, why)
	requireHelperWithdraws(t, oldClient, update.AnyInstall, held, why)
	state := orderState(t, p.i)
	if state.Suspended || state.KeyID != keyID(otherKey) {
		t.Fatalf("the replacement key must be active: %+v", state)
	}
	requireNextBindingAbove(t, &state, held, time.Now())
}

// An inbox file that the recovery cannot read stops the recovery of a
// replacement key. Nothing changes: the private state stays lost, so that the
// next run reads the epochs again, and the caches of the old key stay.
func TestAReplacementKeyAfterALostStateChangesNothingWhileAnInboxFileCannotBeRead(t *testing.T) {
	p := newAutoPass(t, "Alder")
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	held := heldEpoch()
	writeTestFile(t, p.inbox("owner"), heldCache(t, bindingOf(t, p.i).BindingID, held))
	putFolderInPlaceOfCache(t, p.inbox("sibling"))
	if err := p.i.Store.DeleteOrdersState(); err != nil {
		t.Fatal(err)
	}

	err := p.i.keep(otherKey, p.clients)
	if !errors.Is(err, update.ErrUnsafeInbox) {
		t.Fatalf("the replacement key did not report the inbox file: %v", err)
	}
	// A missing state file is an empty state. The recovery that failed must
	// not have saved the state that it made.
	if state, err := p.i.Store.LoadOrdersState(); err != nil || !noOrderState(state) {
		t.Fatalf("the lost state was saved: %+v %v", state, err)
	}
	if fields := inboxFields(t, p.inbox("owner")); fields["payload"] == "" {
		t.Fatalf("the cache of the old key was emptied: %v", fields)
	}
	if helper := helperWithdrawals(t, p.clients[0]); helper[update.AnyInstall] != 0 {
		t.Fatalf("the helper withdrew every install: %v", helper)
	}
	if saved, err := p.i.Store.LoadInstaller(); err != nil || saved.UpdateKey != testKey {
		t.Fatalf("the replacement key was saved: %+v %v", saved, err)
	}
}

// Forget goes on after a failed step. It keeps the floor of the epochs that it
// could read, and it reports the file that it could not read. The limit is that
// the epoch of that file is not in the floor.
func TestForgetAfterALostStateKeepsTheEpochsThatItReadAndReportsTheInboxFileThatItCouldNotRead(t *testing.T) {
	p := newAutoPass(t, "Alder")
	front := newFrontServer(t, p.s)
	front.use(p.i)
	p.i.Control = testControl(t)
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	held := heldEpoch()
	writeTestFile(t, p.inbox("owner"), heldCache(t, bindingOf(t, p.i).BindingID, held))
	putFolderInPlaceOfCache(t, p.inbox("sibling"))
	if err := p.i.Store.DeleteOrdersState(); err != nil {
		t.Fatal(err)
	}

	if err := p.i.Forget(context.Background()); !errors.Is(err, update.ErrUnsafeInbox) {
		t.Fatalf("forget did not report the inbox file: %v", err)
	}
	why := "after forget with an inbox file that could not be read"
	requireFloorOnly(t, p.i.Store, held)
	requireWithdrawnMarker(t, p.inbox("owner"), held, why)
	requireHelperWithdraws(t, p.clients[0], update.AnyInstall, held, why)
}

// The watcher runs the same recovery when the server refused the key. A pass
// that cannot read an inbox file saves nothing: the state stays lost, and the
// next pass runs the recovery again. The pass marks the helper and the caches
// that it could read with the highest epoch of all the files that it could
// read. So a file that it cannot read must not hide the epoch of another file:
// an account of the same client that comes later, or a client that comes
// later. The next pass needs that epoch.
func TestARefusedKeyAfterALostStateReadsTheInboxFilesAgainAfterAPassThatCouldNotReadOne(t *testing.T) {
	for _, tc := range []struct {
		name string
		// put makes the cache that cannot be read and the cache that names
		// the held epoch. It returns the path of each one.
		put func(t *testing.T, p *autoPass, held int64) (refused, naming string)
	}{
		{
			name: "an account of the same client, before the account that names the epoch",
			put: func(t *testing.T, p *autoPass, held int64) (string, string) {
				// The caches of a client are read in name order.
				refused, naming := p.inbox("alt"), p.inbox("owner")
				putFolderInPlaceOfCache(t, refused)
				writeTestFile(t, naming, heldCache(t, bindingOf(t, p.i).BindingID, held))
				return refused, naming
			},
		},
		{
			name: "a client that the watcher knew before the client that names the epoch",
			put: func(t *testing.T, p *autoPass, held int64) (string, string) {
				other := addClient(t, realTempDir(t))
				known := p.i.Store.LoadInstallerState()
				known.Clients = append(known.Clients, other)
				if err := p.i.Store.SaveInstallerState(known); err != nil {
					t.Fatal(err)
				}
				refused, naming := p.inbox("owner"), inboxFileOf(other, "owner")
				putFolderInPlaceOfCache(t, refused)
				writeTestFile(t, naming, fmt.Sprintf("%s = {\n  [\"binding_epoch\"] = %d,\n}\n", update.InboxGlobal, held))
				return refused, naming
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := newAutoPass(t, "Alder")
			front := newFrontServer(t, p.s)
			front.use(p.i)
			p.save("owner", "valid-install-owner", "Alder")
			p.settle()
			// The clock went back after the binding. A cache names the epoch
			// that the game holds.
			held := heldEpoch()
			refused, naming := tc.put(t, p, held)
			if err := p.i.Store.DeleteOrdersState(); err != nil {
				t.Fatal(err)
			}

			front.revoked.Store(true)
			p.now = p.now.Add(20 * time.Minute)
			if _, err := p.i.watchStep(context.Background(), p.w, p.now); !errors.Is(err, update.ErrUnsafeInbox) {
				t.Fatalf("the pass did not report the inbox file: %v", err)
			}
			why := "while the pass cannot read an inbox file"
			if state, err := p.i.Store.LoadOrdersState(); err != nil || !noOrderState(state) {
				t.Fatalf("the pass saved the lost state: %+v %v", state, err)
			}
			requireHelperWithdraws(t, p.clients[0], update.AnyInstall, held, why)
			if got := inboxEpoch(t, naming); got < held {
				t.Fatalf("%s: the cache names epoch %d, and it named %d", why, got, held)
			}

			// The file is a cache again. The next pass runs the recovery again.
			if err := os.Remove(refused); err != nil {
				t.Fatal(err)
			}
			p.now = p.now.Add(sampleEvery)
			if _, err := p.i.watchStep(context.Background(), p.w, p.now); err != nil {
				t.Fatal(err)
			}
			state := orderState(t, p.i)
			if !state.Suspended || state.EpochFloor < held || state.Withdrawn < held {
				t.Fatalf("the pass did not end the import at the held epoch: %+v", state)
			}
			requireNextBindingAbove(t, &state, held, p.now)
		})
	}
}
