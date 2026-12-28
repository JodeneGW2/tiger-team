package installer

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/orders"
	"tigerteam.gg/qm-uploader/internal/update"
	"tigerteam.gg/qm-uploader/internal/wow"
)

// frontServer sits before an order server. It can refuse the manifest read of
// the full refresh, and it accepts the forget call of the key.
type frontServer struct {
	url     string
	revoked atomic.Bool
	// forgetStatus is the status of the forget call. Zero accepts it.
	forgetStatus atomic.Int32
}

func newFrontServer(t *testing.T, s *orderServer) *frontServer {
	t.Helper()
	target, err := url.Parse(s.url)
	if err != nil {
		t.Fatal(err)
	}
	proxy := httputil.NewSingleHostReverseProxy(target)
	front := &frontServer{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/api/addon/raider-latest" && front.revoked.Load():
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":"unauthorized"}`))
		case r.URL.Path == "/api/addon/install/forget":
			if status := front.forgetStatus.Load(); status != 0 {
				w.WriteHeader(int(status))
				_, _ = w.Write([]byte(`{"error":"unauthorized"}`))
				return
			}
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			proxy.ServeHTTP(w, r)
		}
	}))
	t.Cleanup(server.Close)
	front.url = server.URL
	return front
}

func (f *frontServer) use(i *Installer) {
	i.NewClient = func(token string) (*api.Client, error) { return api.New(f.url, token, "test") }
}

func requireInboxEmpty(t *testing.T, path, why string) {
	t.Helper()
	if _, err := os.Stat(path); err != nil {
		return
	}
	if fields := inboxFields(t, path); len(fields) != 0 {
		t.Fatalf("%s: %s holds %v", why, path, fields)
	}
}

func TestStartBindingNeverMovesTheEpochBack(t *testing.T) {
	state := config.NewOrdersState("key")
	now := time.Unix(1000, 0)
	first, second, third := &config.Binding{}, &config.Binding{}, &config.Binding{}
	startBinding(&state, first, now)
	startBinding(&state, second, now)
	startBinding(&state, third, time.Unix(10, 0))
	if first.Epoch != 1000 || second.Epoch != 1001 || third.Epoch != 1002 {
		t.Fatalf("epochs %d %d %d", first.Epoch, second.Epoch, third.Epoch)
	}
	state.Binding = &config.Binding{}
	if !ensureBindingEpoch(&state, now) || state.Binding.Epoch != 1003 || ensureBindingEpoch(&state, now.Add(time.Hour)) {
		t.Fatalf("a binding from before the field gets its epoch once: %+v", state.Binding)
	}
}

func TestInboxPairingCarriesTheEpochOfTheBinding(t *testing.T) {
	p := newAutoPass(t, "Alder")
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	first := bindingOf(t, p.i)
	if first.Epoch <= 0 {
		t.Fatalf("a new binding has no epoch: %+v", first)
	}
	if got := inboxFields(t, p.inbox("owner"))["pairing_epoch"]; got != strconv.FormatInt(first.Epoch, 10) {
		t.Fatalf("the inbox holds epoch %q, the binding %d", got, first.Epoch)
	}

	// A binding from before the field is given an epoch, with the same binding id.
	state := orderState(t, p.i)
	state.Binding.Epoch = 0
	if err := p.i.Store.SaveOrdersState(state); err != nil {
		t.Fatal(err)
	}
	p.later(time.Minute)
	migrated := bindingOf(t, p.i)
	if migrated.BindingID != first.BindingID || migrated.Epoch <= 0 {
		t.Fatalf("the migration changed the binding: %+v", migrated)
	}
	if got := inboxFields(t, p.inbox("owner"))["pairing_epoch"]; got != strconv.FormatInt(migrated.Epoch, 10) {
		t.Fatalf("the migrated epoch is not in the inbox: %q", got)
	}

	// A binding of the bind command has no pairing and no epoch in the inbox.
	manual := newInboxPass(t)
	fields := inboxFields(t, manual.inbox("owner"))
	if _, has := fields["pairing_epoch"]; has {
		t.Fatalf("a manual binding got %v", fields)
	}
}

func (p *inboxPass) inbox(account string) string { return inboxFileOf(p.clients[0], account) }

func TestSyncCommandEmptiesTheInboxOfARevokedKey(t *testing.T) {
	p := newAutoPass(t, "Alder")
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	older, err := os.ReadFile(p.inbox("owner"))
	if err != nil {
		t.Fatal(err)
	}
	state := p.i.stateFor(testKey)
	state.Suspended = true
	if err := p.i.Store.SaveInstallerState(state); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p.inbox("owner"), older, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := p.i.Sync(context.Background()); err == nil {
		t.Fatal("a suspended key synced")
	}
	requireInboxEmpty(t, p.inbox("owner"), "after sync")
}

func TestForgetMarksTheInboxBeforeTheStateGoesAndNeverTakesTheLock(t *testing.T) {
	checkForgetUnderLock(t, 0)
}

func TestManualRebindEmptiesThePreviousInboxAtOnceAndWhileTheNewSaveIsNotProved(t *testing.T) {
	p := newInboxPass(t)
	owner := p.inbox("owner")
	older, err := os.ReadFile(owner)
	if err != nil || inboxFields(t, owner)["payload"] == "" {
		t.Fatalf("the bound account has no inbox: %v", err)
	}

	if err := p.i.BindOrders(context.Background(), "valid-install-sibling"); err != nil {
		t.Fatal(err)
	}
	requireInboxEmpty(t, owner, "after the new bind")

	// The destination is not proved: its save carries no epoch yet. The game
	// writes the older copy back, and the watcher empties it again.
	if err := os.WriteFile(owner, older, 0o600); err != nil {
		t.Fatal(err)
	}
	p.step()
	requireInboxEmpty(t, owner, "while the new destination is not proved")
	if _, err := os.Stat(p.inbox("sibling")); err == nil {
		requireInboxEmpty(t, p.inbox("sibling"), "an unproved destination")
	}

	// Once the save carries the epoch, the new account gets its inbox.
	binding := bindingOf(t, p.i).BindingID
	writeTestFile(t, savedFile(p.clients[0], "sibling"), orderSave("valid-install-sibling", binding, true))
	p.step()
	p.step()
	p.step()
	if inboxFields(t, p.inbox("sibling"))["payload"] == "" {
		t.Fatal("the proved destination got nothing")
	}
	requireInboxEmpty(t, owner, "after the new destination was proved")
}

// copiedSave is a bound manual member with the bound save and a command in it.
type copiedSave struct {
	t       *testing.T
	s       *orderServer
	i       *Installer
	clients []string
	w       *watcher
	now     time.Time
	text    string
}

func newCopiedSave(t *testing.T) *copiedSave {
	t.Helper()
	s := startOrderServer(t)
	i, clients := orderPC(t, s)
	seedBinding(t, i, "valid-install-one", "one")
	text := orderSave("valid-install-one", testBinding, true,
		createCommand("cmd-create-0001", "request-key-one", "Flask of the Titans", orderNote))
	return &copiedSave{t: t, s: s, i: i, clients: clients, w: setupWatcher(), now: time.Unix(1795651210, 0), text: text}
}

func (c *copiedSave) run(passes int) {
	c.t.Helper()
	for range passes {
		step(c.t, c.i, c.w, c.now)
		c.now = c.now.Add(20 * time.Minute)
	}
}

func (c *copiedSave) requireNoSend(why string) {
	c.t.Helper()
	if len(c.s.writes()) != 0 {
		c.t.Fatalf("%s: a command was sent: %v", why, c.s.writes())
	}
	if receipts := orderState(c.t, c.i).Receipts; len(receipts) != 0 {
		c.t.Fatalf("%s: a command was recorded: %v", why, receipts)
	}
}

func TestOrdersSendNothingFromACopyOfTheBoundSave(t *testing.T) {
	t.Run("sibling account of the same client", func(t *testing.T) {
		c := newCopiedSave(t)
		writeTestFile(t, savedFile(c.clients[0], "one"), c.text)
		writeTestFile(t, savedFile(c.clients[0], "two"), c.text)
		c.run(4)
		c.requireNoSend("a copy beside the bound save")
		// The copy goes, and the bound save sends once.
		if err := os.Remove(savedFile(c.clients[0], "two")); err != nil {
			t.Fatal(err)
		}
		c.run(3)
		if len(c.s.writes()) != 1 {
			t.Fatalf("the one save did not send once: %v", c.s.writes())
		}
	})
	t.Run("account of the same name in another client", func(t *testing.T) {
		c := newCopiedSave(t)
		second := filepath.Join(filepath.Dir(c.clients[0]), "_second_")
		writeTestFile(t, filepath.Join(wow.AddonDir(second), "TigerQuartermaster.toc"), "## Interface: 16001\n## Version: 0.8.0\n")
		writeTestFile(t, savedFile(c.clients[0], "one"), c.text)
		writeTestFile(t, savedFile(second, "one"), c.text)
		c.run(4)
		c.requireNoSend("a copy in another client")
	})
	t.Run("the copy is the only save and sits in another account folder", func(t *testing.T) {
		c := newCopiedSave(t)
		writeTestFile(t, savedFile(c.clients[0], "moved"), c.text)
		c.run(4)
		c.requireNoSend("a save outside the bound account folder")
	})
	t.Run("a sibling with its own install does not block the bound save", func(t *testing.T) {
		c := newCopiedSave(t)
		writeTestFile(t, savedFile(c.clients[0], "one"), c.text)
		other := savedFile(c.clients[0], "two")
		writeTestFile(t, other, orderSave("valid-install-two", "", false))
		c.run(2)
		if len(c.s.writes()) != 1 {
			t.Fatalf("a stable sibling with its own install blocked the bound save: %v", c.s.writes())
		}
	})
	t.Run("an automatic binding ignores a copy as well", func(t *testing.T) {
		p := newAutoPass(t, "Alder")
		p.save("owner", "valid-install-owner", "Alder")
		p.settle()
		binding := bindingOf(t, p.i)
		create := createCommand("cmd-"+binding.BindingID+"-1", "rq-"+binding.BindingID+"-1", "Flask of the Titans", orderNote)
		text := identitySave("valid-install-owner", "Alder", identityBase-3600, binding.BindingID, true, create)
		writeTestFile(t, savedFile(p.clients[0], "owner"), text)
		writeTestFile(t, savedFile(p.clients[0], "copy"), text)
		p.later(21 * time.Minute)
		p.later(25 * time.Minute)
		if len(p.s.writes()) != 0 {
			t.Fatalf("a copy of an automatic save sent: %v", p.s.writes())
		}
	})
}

func TestAutoBindCountsEveryOwnedCandidateIncludingThoseAskedBefore(t *testing.T) {
	p := newAutoPass(t, "Alder", "Birch", "Cedar")
	p.save("one", "valid-install-one", "Alder")
	p.save("two", "valid-install-two", "Birch")
	p.settle()
	p.requireNoBinding()
	if p.s.owners() != 2 {
		t.Fatalf("asked %d times", p.s.owners())
	}

	// The second account switches to another owned character. The first is
	// still owned, so the answer is still two owned accounts: nothing binds.
	p.save("two", "valid-install-two", "Cedar")
	p.later(time.Minute)
	p.requireNoBinding()
	p.requireNoInbox()
	if p.s.owners() != 3 {
		t.Fatalf("only the new character is asked about: %d", p.s.owners())
	}

	// Now the first account names a character that nobody owns: one owned
	// account is left, and it binds.
	p.save("one", "valid-install-one", "Dune")
	p.later(time.Minute)
	binding := bindingOf(t, p.i)
	if binding.AccountID != "two" || binding.Character != "Cedar" || !binding.Auto {
		t.Fatalf("binding %+v", binding)
	}
}

func TestAutoBindAnswersBelongToTheMemberKey(t *testing.T) {
	p := newAutoPass(t)
	p.save("one", "valid-install-one", "Cedar")
	p.save("two", "valid-install-two", "Dune")
	p.settle()
	if p.s.owners() != 2 {
		t.Fatalf("asked %d times", p.s.owners())
	}
	p.later(5 * time.Minute)
	if p.s.owners() != 2 {
		t.Fatalf("a refused character was asked about again: %d", p.s.owners())
	}

	// The next key is another member. Its owned characters differ, and no
	// answer of the old key is used for it.
	p.s.edit(func(s *orderServer) { s.owned = map[string]bool{"cedar": true} })
	saveKey(t, p.i.Store, "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", p.i.WoWPath)
	p.later(time.Minute)
	if p.s.owners() != 4 {
		t.Fatalf("the answers of the old key were used: %d questions", p.s.owners())
	}
	if binding := bindingOf(t, p.i); binding.AccountID != "one" {
		t.Fatalf("binding %+v", binding)
	}
}

func TestBindOrdersKeepsTheEpochWhenTheMemberTakesOverAnAutomaticBinding(t *testing.T) {
	p := newAutoPass(t, "Alder")
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	auto := bindingOf(t, p.i)
	if !auto.Auto {
		t.Fatal("the account was not bound by the installer")
	}
	if inboxFields(t, p.inbox("owner"))["pairing"] == "" {
		t.Fatal("the automatic binding put no pairing in the inbox")
	}
	asked := p.s.owners()

	if err := p.i.BindOrders(context.Background(), "valid-install-owner"); err != nil {
		t.Fatal(err)
	}
	// The command removed the automatic inbox. No watcher pass ran yet.
	requireInboxEmpty(t, p.inbox("owner"), "when the bind command returned")
	printed := p.i.Out.(interface{ String() string }).String()
	manual := bindingOf(t, p.i)
	if manual.Auto || manual.Character != "" || manual.BindingID != auto.BindingID || manual.Epoch != auto.Epoch ||
		manual.AccountID != auto.AccountID || manual.InstallID != auto.InstallID {
		t.Fatalf("the takeover changed more than the mode: %+v from %+v", manual, auto)
	}
	if printed != pairingLine(auto.InstallID, auto.BindingID) {
		t.Fatalf("printed %q", printed)
	}

	// A manual binding waits for the member to save the pairing.
	p.later(20 * time.Minute)
	requireInboxEmpty(t, p.inbox("owner"), "before the account saves the manual pairing")
	if p.s.owners() != asked || bindingOf(t, p.i).BindingID != auto.BindingID {
		t.Fatal("the member's own binding was asked about or changed")
	}

	// A save that imported the epoch before the takeover sends as before.
	create := createCommand("cmd-"+auto.BindingID+"-1", "rq-"+auto.BindingID+"-1", "Flask of the Titans", orderNote)
	writeTestFile(t, savedFile(p.clients[0], "owner"), identitySave("valid-install-owner", "Alder", identityBase-3600, auto.BindingID, true, create))
	p.later(21 * time.Minute)
	fields := inboxFields(t, p.inbox("owner"))
	if fields["payload"] == "" || fields["pairing"] != "" || fields["pairing_epoch"] != "" {
		t.Fatalf("a manual binding got %v", fields)
	}
	if len(p.s.writes()) != 1 {
		t.Fatalf("the paired save did not send once: %v", p.s.writes())
	}
	if got := receipt(t, p.i, "valid-install-owner", "cmd-"+auto.BindingID+"-1"); got.Outcome != orders.Applied {
		t.Fatalf("receipt %+v", got)
	}
}

func TestBindOrdersKeepsAnAutomaticBindingWhenItsInboxCannotBeRemoved(t *testing.T) {
	p := newAutoPass(t, "Alder")
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	before := *bindingOf(t, p.i)
	// A folder in the place of the cache makes the removal of the inbox fail.
	if err := os.Remove(p.inbox("owner")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(p.inbox("owner"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := p.i.BindOrders(context.Background(), "valid-install-owner"); !errors.Is(err, update.ErrUnsafeInbox) {
		t.Fatalf("the bind command accepted an inbox that it cannot remove: %v", err)
	}
	if after := bindingOf(t, p.i); *after != before {
		t.Fatalf("a failed removal changed the binding: %+v, was %+v", after, before)
	}

	// The folder is gone. The same command makes the binding manual.
	if err := os.Remove(p.inbox("owner")); err != nil {
		t.Fatal(err)
	}
	if err := p.i.BindOrders(context.Background(), "valid-install-owner"); err != nil {
		t.Fatal(err)
	}
	if after := bindingOf(t, p.i); after.Auto || after.BindingID != before.BindingID || after.Epoch != before.Epoch {
		t.Fatalf("the second command did not make the binding manual: %+v", after)
	}
}
