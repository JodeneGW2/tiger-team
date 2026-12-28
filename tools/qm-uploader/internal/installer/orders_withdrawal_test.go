package installer

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/app"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/lua"
	"tigerteam.gg/qm-uploader/internal/shortcut"
	"tigerteam.gg/qm-uploader/internal/update"
)

// helperWithdrawals reads the helper file of the inbox add-on the way the game
// does: it runs as Lua, and it may hold nothing but the withdrawal record.
func helperWithdrawals(t *testing.T, client string) map[string]int64 {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(inboxFolderOf(client), update.InboxName+".lua"))
	if err != nil {
		t.Fatal(err)
	}
	globals, err := lua.Parse(raw)
	if err != nil {
		t.Fatalf("the helper is not valid Lua: %v\n%s", err, raw)
	}
	record := map[string]int64{}
	if len(globals) == 0 {
		return record
	}
	table, _ := globals[update.InboxWithdrawnGlobal].(*lua.Table)
	if table == nil || len(globals) != 1 {
		t.Fatalf("the helper holds more than the withdrawal record: %v", globals)
	}
	for _, entry := range table.Entries {
		install, _ := entry.Key.(string)
		number, isNumber := entry.Value.(lua.Number)
		epoch, err := strconv.ParseInt(string(number), 10, 64)
		if install == "" || !isNumber || err != nil {
			t.Fatalf("the helper entry %v is not an install and an epoch", entry)
		}
		record[install] = epoch
	}
	return record
}

func forgetPass(t *testing.T, status int32) *autoPass {
	t.Helper()
	p := newAutoPass(t, "Alder")
	front := newFrontServer(t, p.s)
	front.forgetStatus.Store(status)
	front.use(p.i)
	p.i.Control = testControl(t)
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	return p
}

func TestForgetWithdrawsTheInboxAfterLossOfOrderState(t *testing.T) {
	p := forgetPass(t, 0)
	p.requirePayload("before the private state is lost")
	if err := p.i.Store.DeleteOrdersState(); err != nil {
		t.Fatal(err)
	}
	if err := p.i.Forget(context.Background()); err != nil {
		t.Fatal(err)
	}
	requireWithdrawnMarker(t, p.inbox("owner"), 1, "after forget with no private state")
	requireHelperWithdraws(t, p.clients[0], update.AnyInstall, 1, "after loss of private state")
}

func TestForgetKeepsAnOlderWildcardWithdrawalAtItsOriginalEpoch(t *testing.T) {
	p := forgetPass(t, 0)
	state := orderState(t, p.i)
	state.Ended = map[string]int64{update.AnyInstall: 100}
	state.Withdrawn = 100
	if err := p.i.Store.SaveOrdersState(state); err != nil {
		t.Fatal(err)
	}
	sibling := []byte("TigerTeamInboxDB = { [\"binding_epoch\"] = 150 }\n")
	writeTestFile(t, p.inbox("sibling"), string(sibling))
	if err := p.i.Forget(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(p.inbox("sibling")); err != nil || string(got) != string(sibling) {
		t.Fatalf("named withdrawal changed the sibling cache: %q, %v", got, err)
	}
	if record := helperWithdrawals(t, p.clients[0]); record[update.AnyInstall] != 100 || record[state.Binding.InstallID] != state.Binding.Epoch {
		t.Fatalf("unexpected withdrawal epochs: %v", record)
	}
}

func requireHelperWithdraws(t *testing.T, client, install string, atLeast int64, why string) {
	t.Helper()
	if got := helperWithdrawals(t, client)[install]; got < atLeast {
		t.Fatalf("%s: the helper withdraws epoch %d of %s, want at least %d", why, got, install, atLeast)
	}
}

// stuckControl is a watcher that does not stop: it holds the control port and
// ignores the request to quit.
func stuckControl(t *testing.T) app.Control {
	t.Helper()
	control := testControl(t)
	lock, ok := control.Acquire(time.Second)
	if !ok {
		t.Fatal("the control port is not free")
	}
	t.Cleanup(lock.Release)
	return control
}

func TestForgetWithdrawsBeforeAWatcherThatDoesNotStopCanKeepTheOrders(t *testing.T) {
	p := newAutoPass(t, "Alder")
	front := newFrontServer(t, p.s)
	front.forgetStatus.Store(http.StatusUnauthorized)
	front.use(p.i)
	p.i.Control = stuckControl(t)
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	binding := bindingOf(t, p.i)
	release, err := p.i.Lock(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	err = p.i.Forget(ctx)
	if err == nil || !strings.Contains(err.Error(), "did not stop") {
		t.Fatalf("forget did not report the watcher that stayed: %v", err)
	}

	// The stop failed, and the orders are gone all the same.
	requireWithdrawnMarker(t, p.inbox("owner"), binding.Epoch, "after a stop that failed")
	requireHelperWithdraws(t, p.clients[0], "valid-install-owner", binding.Epoch, "after a stop that failed")
	requireFloorOnly(t, p.i.Store, binding.Epoch)
	if _, loadErr := p.i.Store.LoadInstaller(); !errors.Is(loadErr, config.ErrNoKey) {
		t.Fatalf("the key stayed: %v", loadErr)
	}
	var out strings.Builder
	p.i.Out = &out
	if err := p.i.ExportOrders(); err == nil || out.Len() != 0 {
		t.Fatalf("the export worked after forget: %v %q", err, out.String())
	}
}

func TestForgetThatTheServerDoesNotConfirmChangesNothingAndKeepsTheExport(t *testing.T) {
	t.Parallel()
	p := newAutoPass(t, "Alder")
	front := newFrontServer(t, p.s)
	front.forgetStatus.Store(http.StatusServiceUnavailable)
	front.use(p.i)
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	before := inboxFields(t, p.inbox("owner"))
	err := p.i.Forget(context.Background())
	if err == nil || !strings.Contains(err.Error(), "Nothing was changed") {
		t.Fatalf("forget with no answer from the server: %v", err)
	}
	if state := orderState(t, p.i); state.Binding == nil || state.Suspended || state.Snapshot == nil {
		t.Fatalf("an unconfirmed forget changed the private state: %+v", state)
	}
	if after := inboxFields(t, p.inbox("owner")); after["payload"] != before["payload"] || after["payload"] == "" {
		t.Fatal("an unconfirmed forget changed the cache")
	}
	if _, loadErr := p.i.Store.LoadInstaller(); loadErr != nil {
		t.Fatalf("an unconfirmed forget removed the key: %v", loadErr)
	}
	if helper := helperWithdrawals(t, p.clients[0]); len(helper) != 0 {
		t.Fatalf("an unconfirmed forget withdrew %v", helper)
	}
}

func TestAnOlderCacheThatTheGameWritesBackCannotRemoveTheHelperWithdrawal(t *testing.T) {
	p := forgetPass(t, http.StatusUnauthorized)
	binding := bindingOf(t, p.i)
	older, err := os.ReadFile(p.inbox("owner"))
	if err != nil || inboxFields(t, p.inbox("owner"))["pairing"] == "" {
		t.Fatalf("the cache before forget: %v", err)
	}
	if err := p.i.Forget(context.Background()); err != nil {
		t.Fatal(err)
	}
	helper, err := os.ReadFile(filepath.Join(inboxFolderOf(p.clients[0]), update.InboxName+".lua"))
	if err != nil {
		t.Fatal(err)
	}

	// The game was running. Its logout saves the cache that it loaded before the
	// withdrawal. The helper file is not a saved file, so the game cannot save it.
	writeTestFile(t, p.inbox("owner"), string(older))
	if now, err := os.ReadFile(filepath.Join(inboxFolderOf(p.clients[0]), update.InboxName+".lua")); err != nil || string(now) != string(helper) {
		t.Fatalf("the helper changed with the cache: %q %v", now, err)
	}
	requireHelperWithdraws(t, p.clients[0], "valid-install-owner", binding.Epoch, "after the game saved an older cache")
	text := string(helper)
	for _, private := range []string{"payload", "pairing", testKey, "Alder", binding.BindingID, "QMWO1"} {
		if strings.Contains(text, private) {
			t.Fatalf("the helper holds %q:\n%s", private, text)
		}
	}

	// A watcher that runs later never lowers the record, whatever it is given.
	if err := update.ClearInbox(p.clients[0], "", update.Withdrawal{}); err != nil {
		t.Fatal(err)
	}
	if now, _ := os.ReadFile(filepath.Join(inboxFolderOf(p.clients[0]), update.InboxName+".lua")); string(now) != string(helper) {
		t.Fatalf("an empty withdrawal lowered the record:\n%s", now)
	}
}

func TestReinstallAfterForgetGetsAStrictSuccessorEpochInTheSameSecond(t *testing.T) {
	p := forgetPass(t, http.StatusUnauthorized)
	binding := bindingOf(t, p.i)
	if err := p.i.Forget(context.Background()); err != nil {
		t.Fatal(err)
	}
	for name, at := range map[string]time.Time{
		"the same second":        time.Unix(binding.Epoch, 0),
		"a clock that went back": time.Unix(10, 0),
	} {
		state, err := p.i.ordersStateFor(otherKey, at)
		if err != nil {
			t.Fatal(err)
		}
		next := &config.Binding{}
		startBinding(&state, next, at)
		if next.Epoch <= binding.Epoch || next.Epoch <= state.Withdrawn-1 {
			t.Fatalf("%s: the new binding has epoch %d, the old one %d", name, next.Epoch, binding.Epoch)
		}
		if state.Withdrawn >= next.Epoch {
			t.Fatalf("%s: the withdrawal %d reaches the new binding %d", name, state.Withdrawn, next.Epoch)
		}
	}
}

func TestInstallWithdrawsTheOldKeyCacheAtOnceEvenWhenTheAddonInstallFails(t *testing.T) {
	s := newSite(t, "ready")
	s.badHash = true
	r := newRig(t, s, nil)
	r.installer.Store = &config.Store{Dir: t.TempDir()}
	r.installer.Shortcut = shortcut.Target{GOOS: "linux", Home: t.TempDir(), Getenv: func(string) string { return "" }}
	old := config.NewOrdersState(keyID(otherKey))
	old.EpochFloor = 700
	old.Binding = &config.Binding{InstallID: "valid-install-owner", AccountID: "owner", KeyID: old.KeyID, BindingID: strings.Repeat("ab", 16), Epoch: 700}
	if err := r.installer.Store.SaveOrdersState(old); err != nil {
		t.Fatal(err)
	}
	cache := filepath.Join(r.client, "WTF", "Account", "owner", "SavedVariables", update.InboxName+".lua")
	if err := os.MkdirAll(filepath.Dir(cache), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := update.WriteInbox(r.client, "owner", []byte("TigerTeamInboxDB = {\n  [\"payload\"] = \"QMWO1~S~valid-install-owner~private\\nEND\\n\",\n}\n"), update.Withdrawal{}); err != nil {
		t.Fatal(err)
	}

	if _, err := r.installer.Install(context.Background()); err == nil || !strings.Contains(err.Error(), "Nothing was changed") {
		t.Fatalf("the install must fail at the addon: %v", err)
	}
	// No watcher ran. The cache and the helper of the old key are withdrawn.
	requireWithdrawnMarker(t, cache, 700, "after an install that failed")
	requireHelperWithdraws(t, r.client, "valid-install-owner", 700, "after an install that failed")
	state, err := r.installer.Store.LoadOrdersState()
	if err != nil || state.Binding != nil || state.KeyID != keyID(testKey) {
		t.Fatalf("the old binding stayed: %+v %v", state, err)
	}
}

func TestACopyThatAppearsSuspendsAnAutomaticBindingAndKeepsItsOpenAttempt(t *testing.T) {
	p := newAutoPass(t, "Alder")
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	binding := *bindingOf(t, p.i)
	create := createCommand("cmd-"+binding.BindingID+"-1", "rq-"+binding.BindingID+"-1", "Flask of the Titans", orderNote)
	text := identitySave("valid-install-owner", "Alder", identityBase-3600, binding.BindingID, true, create)
	// The reply of the create is lost, so the attempt stays open.
	var lost atomic.Bool
	lost.Store(true)
	p.s.edit(func(s *orderServer) {
		s.reply = func(method, path string, _ []byte, _ int) (int, string, bool) {
			switch {
			case path == "/api/addon/orders/owner":
				return http.StatusOK, `{"owned":true}`, true
			case method == http.MethodPost && lost.Load():
				return 0, "", false
			case method == http.MethodPost:
				return http.StatusOK, fmt.Sprintf(`{"order":%s,"created":true}`, mustJSON(t, testOrder(createdOrderID, "open", memberID, nil))), true
			}
			return http.StatusOK, `{"orders":[]}`, true
		}
	})
	writeTestFile(t, savedFile(p.clients[0], "owner"), text)
	p.later(20 * time.Minute)
	key := "cmd-" + binding.BindingID + "-1"
	open := receipt(t, p.i, "valid-install-owner", key)
	if open.Outcome != "" || open.Attempts != 1 {
		t.Fatalf("the lost reply must leave one open attempt: %+v", open)
	}
	sent := len(p.s.writes())

	// A copy appears, and a full pass runs while it hides the save.
	writeTestFile(t, savedFile(p.clients[0], "copy"), text)
	p.later(20 * time.Minute)
	p.later(5 * time.Minute)
	state := orderState(t, p.i)
	if state.Binding == nil || *state.Binding != binding {
		t.Fatalf("a copy ended or changed the automatic binding: %+v, was %+v", state.Binding, binding)
	}
	if len(state.Queued) == 0 || state.Suspended {
		t.Fatalf("a copy cleared the queue: %+v", state)
	}
	if held := receipt(t, p.i, "valid-install-owner", key); held.Outcome != "" || held.Attempts != 1 {
		t.Fatalf("a copy settled or repeated the attempt: %+v", held)
	}
	if got := len(p.s.writes()); got != sent {
		t.Fatalf("a command was sent while a copy hid the save: %d writes, %d before", got, sent)
	}
	requireInboxEmpty(t, p.inbox("owner"), "while a copy exists")

	// The copy goes. The same pairing and the same attempt go on.
	if err := os.Remove(savedFile(p.clients[0], "copy")); err != nil {
		t.Fatal(err)
	}
	lost.Store(false)
	p.later(5 * time.Minute)
	p.later(5 * time.Minute)
	state = orderState(t, p.i)
	if state.Binding == nil || *state.Binding != binding {
		t.Fatalf("the binding is not the same pairing: %+v, was %+v", state.Binding, binding)
	}
	if done := receipt(t, p.i, "valid-install-owner", key); done.Outcome != "applied" || done.Attempts != 2 {
		t.Fatalf("the open attempt did not resume once: %+v", done)
	}
	if fields := inboxFields(t, p.inbox("owner")); fields["pairing"] == "" || fields["payload"] == "" {
		t.Fatalf("the sole save did not get its inbox back: %v", fields)
	}
}

func TestACopyOfAnUnchangedBoundSaveStopsThePublicationAtOnce(t *testing.T) {
	t.Run("manual binding", func(t *testing.T) {
		p := newInboxPass(t)
		if inboxFields(t, p.inbox("owner"))["payload"] == "" {
			t.Fatal("the bound account has no inbox")
		}
		// The bound save does not change. A copy of it appears in another folder.
		writeTestFile(t, savedFile(p.clients[0], "copy"), orderSave("valid-install-owner", p.binding, true))
		for range 4 {
			p.step()
		}
		requireInboxEmpty(t, p.inbox("owner"), "while a copy of the manual binding exists")
		requireInboxEmpty(t, p.inbox("copy"), "the copy")
		if err := os.Remove(savedFile(p.clients[0], "copy")); err != nil {
			t.Fatal(err)
		}
		for range 4 {
			p.step()
		}
		if inboxFields(t, p.inbox("owner"))["payload"] == "" {
			t.Fatal("the sole save did not get its inbox back")
		}
	})
	t.Run("automatic binding", func(t *testing.T) {
		p := newAutoPass(t, "Alder")
		p.save("owner", "valid-install-owner", "Alder")
		p.settle()
		if inboxFields(t, p.inbox("owner"))["pairing"] == "" {
			t.Fatal("the bound account has no inbox")
		}
		writeTestFile(t, savedFile(p.clients[0], "copy"), identitySave("valid-install-owner", "Alder", identityBase-3600, "", false))
		for range 4 {
			p.step()
		}
		requireInboxEmpty(t, p.inbox("owner"), "while a copy of the automatic binding exists")
		if bindingOf(t, p.i).Auto != true {
			t.Fatal("the copy ended the automatic binding")
		}
		if err := os.Remove(savedFile(p.clients[0], "copy")); err != nil {
			t.Fatal(err)
		}
		for range 4 {
			p.step()
		}
		if inboxFields(t, p.inbox("owner"))["pairing"] == "" {
			t.Fatal("the sole save did not get its inbox back")
		}
	})
}

func TestATransientOwnershipFailureIsAskedAgainWithoutAChangeOfTheSave(t *testing.T) {
	for name, tc := range map[string]struct {
		answer    int32
		attempts  int
		wantBound bool
		outcome   string
	}{
		"the member still owns the character":  {http.StatusOK, 2, true, "applied"},
		"the character moved to another owner": {http.StatusForbidden, 1, false, "unconfirmed"},
		"the server keeps failing":             {http.StatusServiceUnavailable, 1, true, ""},
	} {
		t.Run(name, func(t *testing.T) {
			p := newAutoPass(t, "Alder")
			p.save("owner", "valid-install-owner", "Alder")
			p.settle()
			binding := bindingOf(t, p.i)
			var answer atomic.Int32
			var lost atomic.Bool
			answer.Store(http.StatusOK)
			lost.Store(true)
			p.s.edit(func(s *orderServer) {
				s.reply = func(method, path string, _ []byte, _ int) (int, string, bool) {
					switch {
					case path == "/api/addon/orders/owner" && answer.Load() == http.StatusOK:
						return http.StatusOK, `{"owned":true}`, true
					case path == "/api/addon/orders/owner" && answer.Load() == http.StatusForbidden:
						return http.StatusForbidden, `{"error":"not_owned"}`, true
					case path == "/api/addon/orders/owner":
						return http.StatusServiceUnavailable, `{"error":"retry"}`, true
					case method == http.MethodPost && lost.Load():
						return 0, "", false
					case method == http.MethodPost:
						return http.StatusOK, fmt.Sprintf(`{"order":%s,"created":true}`, mustJSON(t, testOrder(createdOrderID, "open", memberID, nil))), true
					}
					return http.StatusOK, `{"orders":[]}`, true
				}
			})
			key := "cmd-" + binding.BindingID + "-1"
			create := createCommand(key, "rq-"+binding.BindingID+"-1", "Flask of the Titans", orderNote)
			writeTestFile(t, savedFile(p.clients[0], "owner"), identitySave("valid-install-owner", "Alder", identityBase-3600, binding.BindingID, true, create))
			p.settle()
			p.step()
			if open := receipt(t, p.i, "valid-install-owner", key); open.Outcome != "" || open.Attempts != 1 {
				t.Fatalf("the lost reply must leave one open attempt: %+v", open)
			}
			lost.Store(false)

			// The full pass asks again, and the server cannot answer. Nothing is sent.
			answer.Store(http.StatusServiceUnavailable)
			p.later(20 * time.Minute)
			asked := p.s.owners()
			p.step()
			p.step()
			if got := receipt(t, p.i, "valid-install-owner", key); got.Attempts != 1 || p.s.owners() != asked {
				t.Fatalf("the question or the command was repeated inside the retry time: %+v", got)
			}

			// The retry time is over. The save is the same and no full pass is due, and
			// the question is asked again before the open attempt is sent again.
			answer.Store(tc.answer)
			for range 8 {
				p.step()
			}
			got := receipt(t, p.i, "valid-install-owner", key)
			if got.Attempts != tc.attempts || got.Outcome != tc.outcome {
				t.Fatalf("attempts %d outcome %q, want %d %q", got.Attempts, got.Outcome, tc.attempts, tc.outcome)
			}
			if tc.answer != http.StatusServiceUnavailable && p.s.owners() == asked {
				t.Fatal("the question stayed unasked after its retry time")
			}
			if state := orderState(t, p.i); (state.Binding != nil) != tc.wantBound {
				t.Fatalf("binding %+v, want bound %t", state.Binding, tc.wantBound)
			}
			if tc.answer == http.StatusForbidden {
				requireInboxEmpty(t, p.inbox("owner"), "after a genuine refusal")
			}
		})
	}
}
