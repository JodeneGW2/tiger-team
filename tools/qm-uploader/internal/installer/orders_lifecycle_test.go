package installer

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/orders"
	"tigerteam.gg/qm-uploader/internal/update"
)

// The lifecycle tests keep one rule: a withdrawal is a different state from a
// missing or late answer. The addon drops private orders for the first only.

func requireWithdrawnMarker(t *testing.T, path string, atLeast int64, why string) int64 {
	t.Helper()
	fields := inboxFields(t, path)
	if len(fields) != 0 {
		t.Fatalf("%s: the inbox still holds %v", why, fields)
	}
	epoch, ok := inboxNumber(t, path, "withdrawn_epoch")
	if !ok || epoch < atLeast {
		t.Fatalf("%s: the inbox names withdrawn epoch %d (%v), want at least %d", why, epoch, ok, atLeast)
	}
	return epoch
}

// requireFloorOnly checks that forget left the epoch floor and the withdrawals
// and nothing else of the private state: no key id, binding, order, receipt or
// save path.
func requireFloorOnly(t *testing.T, store *config.Store, atLeast int64) {
	t.Helper()
	state, err := store.LoadOrdersState()
	if err != nil {
		t.Fatal(err)
	}
	if state.KeyID != "" || state.Binding != nil || state.Snapshot != nil || state.Suspended || state.LastError != "" ||
		len(state.Receipts)+len(state.Sources)+len(state.Installs)+len(state.Queued) != 0 {
		t.Fatalf("forget left private order state: %+v", state)
	}
	if state.EpochFloor < atLeast || state.Withdrawn < atLeast || state.EpochFloor < state.Withdrawn {
		t.Fatalf("the epoch floor %d and the withdrawal %d are under %d", state.EpochFloor, state.Withdrawn, atLeast)
	}
}

func TestRevokedKeyWithdrawsThePrivateOrdersAndStopsTheExport(t *testing.T) {
	p := newAutoPass(t, "Alder")
	front := newFrontServer(t, p.s)
	front.use(p.i)
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	binding := bindingOf(t, p.i)
	before := orderState(t, p.i)
	if before.Snapshot == nil {
		t.Fatal("the member has no snapshot before the revocation")
	}
	var out bytes.Buffer
	p.i.Out = &out
	if err := p.i.ExportOrders(); err != nil || !strings.HasPrefix(out.String(), "QMWO1~S~") {
		t.Fatalf("the export before the revocation: %v %q", err, out.String())
	}

	path := p.inbox("owner")
	saved, err := os.ReadFile(path)
	if err != nil || len(inboxFields(t, path)) != 3 {
		t.Fatalf("the account has no inbox before the revocation: %v", err)
	}
	front.revoked.Store(true)
	p.now = p.now.Add(20 * time.Minute)
	if _, err := p.i.watchStep(context.Background(), p.w, p.now); !api.IsRevoked(err) {
		t.Fatalf("the manifest refusal was not reported: %v", err)
	}
	if !p.i.stateFor(testKey).Suspended {
		t.Fatal("a revoked key did not stop the craft sync")
	}
	state := orderState(t, p.i)
	if state.Binding != nil || state.Snapshot != nil || !state.Suspended || len(state.Queued) != 0 {
		t.Fatalf("the private state kept its orders: %+v", state)
	}
	if state.Withdrawn < binding.Epoch || state.EpochFloor < state.Withdrawn {
		t.Fatalf("the state withdraws epoch %d with floor %d, the binding had %d", state.Withdrawn, state.EpochFloor, binding.Epoch)
	}
	for _, receipt := range state.Receipts {
		if receipt.OrderID != "" || len(receipt.Candidates) != 0 {
			t.Fatalf("a receipt kept order data: %+v", receipt)
		}
	}
	requireWithdrawnMarker(t, p.inbox("owner"), binding.Epoch, "after the refusal")

	out.Reset()
	if err := p.i.ExportOrders(); !errors.Is(err, errOrdersRevoked) || out.Len() != 0 {
		t.Fatalf("the export of a refused key: %v %q", err, out.String())
	}
	if err := p.i.BindOrders(context.Background(), "valid-install-owner"); !errors.Is(err, errOrdersRevoked) {
		t.Fatalf("a refused key bound an account: %v", err)
	}

	writeTestFile(t, path, string(saved))
	p.now = p.now.Add(sampleEvery)
	p.step()
	requireInboxEmpty(t, path, "after the older copy came back")

	// The game writes its older copy back. The next pass puts the marker back.
	older := "TigerTeamInboxDB = {\n  [\"payload\"] = \"QMWO1~S~valid-install-owner~" + binding.BindingID + "~10~0\\nEND\\n\",\n}\n"
	writeTestFile(t, p.inbox("owner"), older)
	p.now = p.now.Add(sampleEvery)
	_, _ = p.i.watchStep(context.Background(), p.w, p.now)
	requireWithdrawnMarker(t, p.inbox("owner"), binding.Epoch, "after a stale game write")
}

func TestOrdersExportStopsWhenOnlyTheOrderRouteRefusesTheKey(t *testing.T) {
	p := newAutoPass(t, "Alder")
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	binding := bindingOf(t, p.i)
	p.s.edit(func(s *orderServer) {
		s.reply = func(_, _ string, _ []byte, _ int) (int, string, bool) {
			return http.StatusUnauthorized, `{"error":"unauthorized"}`, true
		}
	})
	p.later(20 * time.Minute)
	state := orderState(t, p.i)
	if state.Binding != nil || state.Snapshot != nil || !state.Suspended {
		t.Fatalf("a refusal on the order routes left the binding: %+v", state)
	}
	requireWithdrawnMarker(t, p.inbox("owner"), binding.Epoch, "after an order route refusal")
	if err := p.i.ExportOrders(); !errors.Is(err, errOrdersRevoked) {
		t.Fatalf("export after an order route refusal: %v", err)
	}
}

func TestATransientFailureNeverWithdraws(t *testing.T) {
	for name, script := range map[string]func(method, path string, body []byte, count int) (int, string, bool){
		"server error": func(method, _ string, _ []byte, _ int) (int, string, bool) {
			return http.StatusInternalServerError, `{"error":"broken"}`, true
		},
		"no answer": func(method, _ string, _ []byte, _ int) (int, string, bool) { return 0, "", false },
		"rate limit": func(method, _ string, _ []byte, _ int) (int, string, bool) {
			return http.StatusTooManyRequests, `{"error":"slow"}`, true
		},
	} {
		t.Run(name, func(t *testing.T) {
			p := newAutoPass(t, "Alder")
			p.save("owner", "valid-install-owner", "Alder")
			p.settle()
			path := p.inbox("owner")
			if fields := inboxFields(t, path); fields["payload"] == "" {
				t.Fatal("the account has no payload before the failure")
			}
			p.s.edit(func(s *orderServer) { s.reply = script })
			p.later(20 * time.Minute)
			p.later(5 * time.Minute)
			fields := inboxFields(t, path)
			if fields["payload"] == "" {
				t.Fatalf("a transient failure took the payload: %v", fields)
			}
			if _, has := inboxNumber(t, path, "withdrawn_epoch"); has {
				t.Fatal("a transient failure wrote a withdrawal")
			}
			state := orderState(t, p.i)
			if state.Binding == nil || state.Snapshot == nil || state.Suspended && name != "unauthorized" {
				t.Fatalf("a transient failure ended the binding: %+v", state)
			}
		})
	}
}

func TestUpdateAfterA401WithdrawsEverythingEvenWhenTheNewInstallFails(t *testing.T) {
	p := newAutoPass(t, "Alder")
	front := newFrontServer(t, p.s)
	front.use(p.i)
	p.i.Control = testControl(t)
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	binding := bindingOf(t, p.i)
	if orderState(t, p.i).Snapshot == nil {
		t.Fatal("no snapshot before the update")
	}
	front.revoked.Store(true)

	// The command owns the lock. Update must not take it again.
	release, err := p.i.Lock(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var out bytes.Buffer
	p.i.Out = &out
	_, err = p.i.Update(ctx)
	if err == nil || errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("the update after a 401 must fail at the install flow and never wait for the lock: %v", err)
	}

	// A new installer process finds nothing of the old key and nothing private.
	restarted := &Installer{Store: p.i.Store, WoWPath: p.i.WoWPath, Out: &bytes.Buffer{}, Shortcut: p.i.Shortcut, Control: p.i.Control, NewClient: p.i.NewClient}
	if _, err := restarted.Store.LoadInstaller(); !errors.Is(err, config.ErrNoKey) {
		t.Fatalf("the refused key stayed: %v", err)
	}
	state := orderState(t, restarted)
	if state.Binding != nil || state.Snapshot != nil || state.Withdrawn < binding.Epoch || state.EpochFloor < state.Withdrawn {
		t.Fatalf("the private state of the old key stayed: %+v", state)
	}
	requireWithdrawnMarker(t, p.inbox("owner"), binding.Epoch, "after the update")
	if err := restarted.ExportOrders(); err == nil {
		t.Fatal("an export worked with no key")
	}
}

func TestForgetWithdrawsTheAddonOrdersOnA401AndLeavesNothingBehind(t *testing.T) {
	checkForgetUnderLock(t, http.StatusUnauthorized)
}

func checkForgetUnderLock(t *testing.T, status int32) {
	t.Helper()
	p := newAutoPass(t, "Alder")
	front := newFrontServer(t, p.s)
	front.forgetStatus.Store(status)
	front.use(p.i)
	p.i.Control = testControl(t)
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	if len(inboxFields(t, p.inbox("owner"))) != 3 {
		t.Fatal("the account has no inbox before forget")
	}
	binding := bindingOf(t, p.i)
	if orderState(t, p.i).Snapshot == nil {
		t.Fatal("no snapshot before forget")
	}
	release, err := p.i.Lock(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := p.i.Forget(ctx); err != nil {
		t.Fatal(err)
	}
	requireWithdrawnMarker(t, p.inbox("owner"), binding.Epoch, "after forget")
	for _, name := range []string{"installer.json", "installer-state.json"} {
		if _, err := os.Stat(filepath.Join(p.i.Store.Dir, name)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("forget left %s: %v", name, err)
		}
	}
	requireFloorOnly(t, p.i.Store, binding.Epoch)
	// The addon and the account saves stay. Only the private cache changed.
	if _, err := os.Stat(savedFile(p.clients[0], "owner")); err != nil {
		t.Fatalf("forget touched the save of the game: %v", err)
	}
	if state, err := p.i.Store.LoadOrdersState(); err != nil || state.Binding != nil || state.KeyID != "" {
		t.Fatalf("the private state stayed: %+v %v", state, err)
	}
}

func TestForgetReportsAnInboxThatCannotBeMarked(t *testing.T) {
	p := newAutoPass(t, "Alder")
	front := newFrontServer(t, p.s)
	front.use(p.i)
	p.i.Control = testControl(t)
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	// A link in the place of the cache is refused, and the error is returned.
	path := p.inbox("owner")
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	mustLink(t, filepath.Join(p.clients[0], "elsewhere.lua"), path)
	err := p.i.Forget(context.Background())
	if !errors.Is(err, update.ErrUnsafeInbox) {
		t.Fatalf("forget hid a cleanup error: %v", err)
	}
	// The private files of this PC are gone all the same.
	if _, statErr := os.Stat(filepath.Join(p.i.Store.Dir, "installer.json")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatal("forget kept the key after a cleanup error")
	}
	requireFloorOnly(t, p.i.Store, 1)
}

func TestKeyRotationKeepsTheOrderOfBindingsAndWithdrawsTheOldOne(t *testing.T) {
	p := newAutoPass(t, "Alder")
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	first := bindingOf(t, p.i)

	// A new member key, and nobody owns the character: the old binding is gone,
	// its orders are withdrawn, and no new binding exists.
	p.s.edit(func(s *orderServer) { s.owned = map[string]bool{} })
	saveKey(t, p.i.Store, "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff", p.i.WoWPath)
	p.later(time.Minute)
	state := orderState(t, p.i)
	if state.Binding != nil || state.Snapshot != nil {
		t.Fatalf("the old key left its binding or snapshot: %+v", state)
	}
	if state.Withdrawn < first.Epoch || state.EpochFloor < first.Epoch {
		t.Fatalf("the floor %d and the withdrawal %d are under the old epoch %d", state.EpochFloor, state.Withdrawn, first.Epoch)
	}
	withdrawn := requireWithdrawnMarker(t, p.inbox("owner"), first.Epoch, "after the key changed")

	// The member now owns the character with the new key. The next binding is
	// above everything that the account was told to drop, in the same second.
	p.s.edit(func(s *orderServer) { s.owned = map[string]bool{"alder": true} })
	p.save("owner", "valid-install-owner", "Alder")
	p.later(31 * time.Minute)
	second := bindingOf(t, p.i)
	if second.BindingID == first.BindingID || second.Epoch <= withdrawn || second.Epoch <= first.Epoch {
		t.Fatalf("the new binding %+v is not above epoch %d and %d", second, withdrawn, first.Epoch)
	}
	// The game saved the pairing. The inbox of the account carries the new epoch.
	if got, ok := inboxNumber(t, p.inbox("owner"), "pairing_epoch"); !ok || got != second.Epoch {
		t.Fatalf("the inbox pairing epoch %d (%v), the binding %d", got, ok, second.Epoch)
	}
}

func TestEpochsRiseAfterEveryEndTheSameSecondAndBackwardTime(t *testing.T) {
	state := config.NewOrdersState("key one")
	now := time.Unix(1000, 0)
	first := &config.Binding{}
	startBinding(&state, first, now)
	endBinding(&state, "binding_changed", now)
	if state.Withdrawn != first.Epoch || state.Binding != nil {
		t.Fatalf("an ended binding must be withdrawn: %+v", state)
	}
	second := &config.Binding{}
	startBinding(&state, second, now)
	state = rebindOrdersState(state, "key two", now)
	if state.Withdrawn < second.Epoch || state.Binding != nil {
		t.Fatalf("a changed key must withdraw the old binding: %+v", state)
	}
	third := &config.Binding{}
	startBinding(&state, third, time.Unix(10, 0))
	if first.Epoch != 1000 || second.Epoch != 1001 || third.Epoch != 1002 {
		t.Fatalf("epochs %d %d %d", first.Epoch, second.Epoch, third.Epoch)
	}
	if state.Withdrawn >= third.Epoch {
		t.Fatalf("the withdrawal %d reaches the next binding %d", state.Withdrawn, third.Epoch)
	}

	// The floor is saved. A restart, a lost binding and a clock that went back
	// still give a higher epoch.
	store := &config.Store{Dir: t.TempDir()}
	if err := store.SaveOrdersState(state); err != nil {
		t.Fatal(err)
	}
	loaded, err := store.LoadOrdersState()
	if err != nil {
		t.Fatal(err)
	}
	endBinding(&loaded, "identity_changed", time.Unix(5, 0))
	fourth := &config.Binding{}
	startBinding(&loaded, fourth, time.Unix(5, 0))
	if fourth.Epoch != 1003 || loaded.Withdrawn != 1002 {
		t.Fatalf("after a restart: epoch %d withdrawn %d", fourth.Epoch, loaded.Withdrawn)
	}

	// A binding of an older state that has an epoch above the floor raises it.
	legacy := config.NewOrdersState("key")
	legacy.Binding = &config.Binding{Epoch: 5000}
	if !ensureBindingEpoch(&legacy, time.Unix(1, 0)) || legacy.EpochFloor != 5000 {
		t.Fatalf("the floor did not take the epoch of the binding: %+v", legacy)
	}
	next := &config.Binding{}
	startBinding(&legacy, next, time.Unix(1, 0))
	if next.Epoch != 5001 || legacy.Withdrawn != 5000 {
		t.Fatalf("a legacy binding was passed: %+v %d", next, legacy.Withdrawn)
	}
}

func TestManualBindFollowsTheEpochOrderAndTheInboxCarriesTheEpoch(t *testing.T) {
	p := newInboxPass(t)
	first := bindingOf(t, p.i)
	if got, ok := inboxNumber(t, p.inbox("owner"), "binding_epoch"); !ok || got != first.Epoch {
		t.Fatalf("the cache of a manual binding names epoch %d (%v), the binding has %d", got, ok, first.Epoch)
	}
	if _, has := inboxNumber(t, p.inbox("owner"), "pairing_epoch"); has {
		t.Fatal("a manual binding got an automatic pairing")
	}

	// The clock of the PC went back: the earlier binding had a time far ahead.
	state := orderState(t, p.i)
	state.EpochFloor = time.Now().Add(2 * time.Hour).Unix()
	if err := p.i.Store.SaveOrdersState(state); err != nil {
		t.Fatal(err)
	}
	if err := p.i.BindOrders(context.Background(), "valid-install-sibling"); err != nil {
		t.Fatal(err)
	}
	second := bindingOf(t, p.i)
	if second.Epoch != state.EpochFloor+1 {
		t.Fatalf("a bind after a backward clock got epoch %d, want %d", second.Epoch, state.EpochFloor+1)
	}
	// The binding moved to another account: the account of the old binding is
	// withdrawn up to the old epoch, and the new epoch is above it.
	marker := requireWithdrawnMarker(t, p.inbox("owner"), first.Epoch, "after a bind of another account")
	if marker >= second.Epoch {
		t.Fatalf("the marker %d reaches the new binding %d", marker, second.Epoch)
	}
	// Binds in a row, in one second, stay in order.
	last := second.Epoch
	for _, install := range []string{"valid-install-owner", "valid-install-sibling", "valid-install-owner"} {
		if err := p.i.BindOrders(context.Background(), install); err != nil {
			t.Fatal(err)
		}
		if got := bindingOf(t, p.i).Epoch; got != last+1 {
			t.Fatalf("a bind in a row got epoch %d, want %d", got, last+1)
		}
		last++
	}
	// A repeat of the same account keeps the epoch.
	if err := p.i.BindOrders(context.Background(), "valid-install-owner"); err != nil || bindingOf(t, p.i).Epoch != last {
		t.Fatalf("a repeat bind moved the epoch: %v", err)
	}
}

func TestAnOpenAttemptSurvivesACopyAndResumesWhenTheSaveIsAlone(t *testing.T) {
	c := newCopiedSave(t)
	writeTestFile(t, savedFile(c.clients[0], "one"), c.text)
	// The first reply is lost, so the attempt stays open.
	c.s.edit(loseWriteReplies)
	c.run(3)
	open := receipt(t, c.i, "valid-install-one", "cmd-create-0001")
	if open.Outcome != "" || open.Attempts < 1 {
		t.Fatalf("a lost reply must stay open: %+v", open)
	}

	// A copy appears. Nothing is sent and nothing is settled while it hides the save.
	writeTestFile(t, savedFile(c.clients[0], "two"), c.text)
	before := len(c.s.writes())
	c.run(6)
	if got := len(c.s.writes()); got != before {
		t.Fatalf("a command was sent while a copy hid the save: %d writes, %d before", got, before)
	}
	held := receipt(t, c.i, "valid-install-one", "cmd-create-0001")
	if held.Outcome != "" || held.Attempts != open.Attempts {
		t.Fatalf("a copy settled or repeated the open attempt: %+v, was %+v", held, open)
	}
	if queued := orderState(t, c.i).Queued; len(queued) == 0 {
		t.Fatal("the last known commands were dropped while a copy hid the save")
	}

	// The copy goes, and the same command is asked again once, with its own key.
	if err := os.Remove(savedFile(c.clients[0], "two")); err != nil {
		t.Fatal(err)
	}
	c.s.edit(func(s *orderServer) { s.reply = nil })
	c.run(4)
	done := receipt(t, c.i, "valid-install-one", "cmd-create-0001")
	if done.Outcome != orders.Applied || done.Attempts != open.Attempts+1 {
		t.Fatalf("the command did not resume when the save was alone: %+v", done)
	}
	if got := len(c.s.writes()) - before; got != 1 {
		t.Fatalf("the resumed command was sent %d times", got)
	}
}

func TestACopyThatAppearedAMinuteAgoStopsTheSend(t *testing.T) {
	c := newCopiedSave(t)
	writeTestFile(t, savedFile(c.clients[0], "one"), c.text)
	at := c.now
	step(c.t, c.i, c.w, at)
	// The copy appears seconds after the last discovery. The send waits for the
	// copy to be stable, and then it sees the repeated install and sends nothing.
	writeTestFile(t, savedFile(c.clients[0], "two"), c.text)
	for n := 1; n <= 6; n++ {
		step(c.t, c.i, c.w, at.Add(time.Duration(n)*sampleEvery))
	}
	c.requireNoSend("a copy that appeared after the last discovery")
	if err := os.Remove(savedFile(c.clients[0], "two")); err != nil {
		t.Fatal(err)
	}
	for n := 7; n <= 12; n++ {
		step(c.t, c.i, c.w, at.Add(time.Duration(n)*sampleEvery))
	}
	if len(c.s.writes()) != 1 {
		t.Fatalf("the save did not send once after the copy went: %v", c.s.writes())
	}
}

func ownerScript(owned map[string]bool, failCedarOnce *bool) func(method, path string, body []byte, count int) (int, string, bool) {
	return func(method, path string, body []byte, _ int) (int, string, bool) {
		if path != "/api/addon/orders/owner" {
			return http.StatusOK, `{"orders":[]}`, true
		}
		ask := strings.ToLower(string(body))
		if failCedarOnce != nil && *failCedarOnce && strings.Contains(ask, "cedar") {
			*failCedarOnce = false
			return http.StatusServiceUnavailable, `{"error":"retry"}`, true
		}
		for name, yes := range owned {
			if yes && strings.Contains(ask, name) {
				return http.StatusOK, `{"owned":true}`, true
			}
		}
		return http.StatusForbidden, `{"error":"not_owned"}`, true
	}
}

func ownerAsks(s *orderServer, name string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	asks := 0
	for index, request := range s.requests {
		if request == ownerRequest && strings.Contains(strings.ToLower(s.bodies[index]), name) {
			asks++
		}
	}
	return asks
}

func TestAutoBindAsksTheServerAgainBeforeItBinds(t *testing.T) {
	for name, tc := range map[string]struct {
		later      map[string]bool
		wantAsks   int
		wantBinded bool
	}{
		"the character moved to another member": {map[string]bool{}, 2, false},
		"a second account became the members":   {map[string]bool{"alder": true, "birch": true}, 1, false},
		"nothing moved":                         {map[string]bool{"alder": true}, 2, true},
	} {
		t.Run(name, func(t *testing.T) {
			p := newAutoPass(t)
			p.save("one", "valid-install-one", "Alder")
			p.save("two", "valid-install-two", "Birch")
			p.save("three", "valid-install-three", "Cedar")
			// The ask for Cedar fails once, so the pass stops with Alder (owned)
			// and Birch (not owned) answered and cached.
			failOnce := true
			p.s.edit(func(s *orderServer) { s.reply = ownerScript(map[string]bool{"alder": true}, &failOnce) })
			p.settle()
			p.requireNoBinding()
			if ownerAsks(p.s, "alder") != 1 {
				t.Fatalf("Alder was asked %d times before the failure", ownerAsks(p.s, "alder"))
			}

			// Within the 30 minutes of the cache, ownership changes. Alder alone
			// looks owned from the cache, so the server is asked about it again.
			p.s.edit(func(s *orderServer) { s.reply = ownerScript(tc.later, nil) })
			p.later(2 * time.Minute)
			if got := ownerAsks(p.s, "alder"); got != tc.wantAsks {
				t.Fatalf("Alder was asked %d times, want %d", got, tc.wantAsks)
			}
			binding := orderState(t, p.i).Binding
			if tc.wantBinded != (binding != nil) {
				t.Fatalf("binding %+v, want bound %t", binding, tc.wantBinded)
			}
			if binding != nil && binding.AccountID != "one" {
				t.Fatalf("bound the wrong account: %+v", binding)
			}
		})
	}
}

func TestAWithdrawalTouchesOnlyTheExistingInboxCaches(t *testing.T) {
	p := newAutoPass(t, "Alder")
	front := newFrontServer(t, p.s)
	front.use(p.i)
	p.save("owner", "valid-install-owner", "Alder")
	p.save("sibling", "valid-install-sibling", "Birch")
	p.settle()
	binding := bindingOf(t, p.i)
	// Files that a withdrawal must not touch: both saves of the addon, the data
	// of another addon, and an account that has no cache.
	other := filepath.Join(filepath.Dir(savedFile(p.clients[0], "owner")), "OtherAddon.lua")
	writeTestFile(t, other, "OtherAddonDB = { private = true }\n")
	untouched := map[string]string{}
	for _, path := range []string{savedFile(p.clients[0], "owner"), savedFile(p.clients[0], "sibling"), other} {
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		untouched[path] = string(raw)
	}
	if _, err := os.Stat(p.inbox("sibling")); err == nil {
		t.Fatal("the sibling account had an inbox before the withdrawal")
	}

	front.revoked.Store(true)
	p.now = p.now.Add(20 * time.Minute)
	_, _ = p.i.watchStep(context.Background(), p.w, p.now)
	requireWithdrawnMarker(t, p.inbox("owner"), binding.Epoch, "the bound account")
	if _, err := os.Stat(p.inbox("sibling")); err == nil {
		t.Fatal("a withdrawal made an inbox for the sibling account")
	}
	for path, text := range untouched {
		if raw, err := os.ReadFile(path); err != nil || string(raw) != text {
			t.Fatalf("the withdrawal changed %s: %q %v", path, raw, err)
		}
	}
	// The fixed files of the inbox stay, and hold no member data.
	toc, err := os.ReadFile(filepath.Join(inboxFolderOf(p.clients[0]), "TigerTeamInbox.toc"))
	if err != nil || !strings.Contains(string(toc), "LoadOnDemand: 1") {
		t.Fatalf("the manifest of the inbox changed: %v", err)
	}
}
