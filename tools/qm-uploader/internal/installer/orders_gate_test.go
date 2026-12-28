package installer

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/update"
	"tigerteam.gg/qm-uploader/internal/wow"
)

// These tests cover the one gate of the inbox. They use synthetic saves and a
// loopback server, and they cross the sequences that a single lifecycle test
// cannot: a retry time with a copy, a restart with a question that is still
// open, a withdrawal beside an account of another install, and a change of the
// WoW folder.

const (
	ordersRoute = "/api/addon/orders/"
	rateLimited = http.StatusTooManyRequests
)

// failOrderRoutes makes every order route answer 429 with a Retry-After of 42
// seconds, so the order pass waits for a retry time that is longer than the
// steps of a test. The owner route answers by ownerStatus.
func failOrderRoutes(s *orderServer, ownerStatus *atomic.Int32) {
	s.edit(func(s *orderServer) {
		s.reply = func(_, path string, _ []byte, _ int) (int, string, bool) {
			if path == ordersRoute+"owner" {
				switch status := int(ownerStatus.Load()); status {
				case http.StatusOK:
					return status, `{"owned":true}`, true
				default:
					return status, `{"error":"retry"}`, true
				}
			}
			return rateLimited, `{"error":"slow"}`, true
		}
	})
}

func (p *autoPass) requireWaiting(why string) {
	p.t.Helper()
	if state := orderState(p.t, p.i); !state.RetryAt.After(p.now) {
		p.t.Fatalf("%s: the order pass is not waiting for a retry time: retry at %v, now %v", why, state.RetryAt, p.now)
	}
}

func (p *autoPass) requirePayload(why string) {
	p.t.Helper()
	if inboxFields(p.t, p.inbox("owner"))["payload"] == "" {
		p.t.Fatalf("%s: the bound account has no payload", why)
	}
}

func TestACopyThatAppearsWhileTheOrderPassWaitsStopsThePublicationOfAManualBinding(t *testing.T) {
	p := newInboxPass(t)
	if inboxFields(t, p.inbox("owner"))["payload"] == "" {
		t.Fatal("the bound account has no inbox")
	}
	var owner atomic.Int32
	owner.Store(http.StatusOK)
	failOrderRoutes(p.s, &owner)
	p.now = p.now.Add(20 * time.Minute)
	p.step()
	p.step()
	if state := orderState(t, p.i); !state.RetryAt.After(p.now) {
		t.Fatalf("the order pass is not waiting: %+v", state.RetryAt)
	}

	// The bound save does not change. A stable copy of it appears while the
	// order pass waits and reads nothing.
	writeTestFile(t, savedFile(p.clients[0], "copy"), orderSave("valid-install-owner", p.binding, true))
	for range 4 {
		p.step()
	}
	if state := orderState(t, p.i); !state.RetryAt.After(p.now) {
		t.Fatal("the retry time ended before the copy was counted, so the test proves nothing")
	}
	requireInboxEmpty(t, p.inbox("owner"), "while a copy exists during a retry time")
	requireInboxEmpty(t, p.inbox("copy"), "the copy")

	// The copy goes. The proof of the save is the same, so the inbox returns
	// without waiting for the retry time: the retry time is request timing only.
	if err := os.Remove(savedFile(p.clients[0], "copy")); err != nil {
		t.Fatal(err)
	}
	for range 3 {
		p.step()
	}
	if inboxFields(t, p.inbox("owner"))["payload"] == "" {
		t.Fatal("the sole save did not get its inbox back")
	}
}

func TestACopyThatAppearsWhileTheOrderPassWaitsStopsThePublicationOfAnAutomaticBinding(t *testing.T) {
	p := newAutoPass(t, "Alder")
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	var owner atomic.Int32
	owner.Store(http.StatusOK)
	failOrderRoutes(p.s, &owner)
	p.later(20 * time.Minute)
	p.requireWaiting("after the failed pass")
	if state := orderState(t, p.i); state.OwnerPending {
		t.Fatal("a failure of an order route is not a question about the owner")
	}
	// A wait for an order route is not a wait for authority: the inbox stays.
	p.step()
	p.requirePayload("during a retry time of the order routes")

	writeTestFile(t, savedFile(p.clients[0], "copy"), identitySave("valid-install-owner", "Alder", identityBase-3600, "", false))
	for range 4 {
		p.step()
	}
	p.requireWaiting("after the copy was counted")
	requireInboxEmpty(t, p.inbox("owner"), "while a copy exists during a retry time")
	if bindingOf(t, p.i).Auto != true {
		t.Fatal("the copy ended the automatic binding")
	}
	if err := os.Remove(savedFile(p.clients[0], "copy")); err != nil {
		t.Fatal(err)
	}
	for range 3 {
		p.step()
	}
	p.requirePayload("after the copy went")
}

func TestAnOwnerQuestionThatFailedSurvivesARestartAndACopyThatGoes(t *testing.T) {
	p := newAutoPass(t, "Alder")
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	p.requirePayload("before the failure")
	var owner atomic.Int32
	owner.Store(http.StatusServiceUnavailable)
	p.s.edit(func(s *orderServer) {
		s.reply = func(_, path string, _ []byte, _ int) (int, string, bool) {
			if path == ordersRoute+"owner" {
				if status := int(owner.Load()); status != http.StatusOK {
					return status, `{"error":"retry"}`, true
				}
				return http.StatusOK, `{"owned":true}`, true
			}
			return http.StatusOK, `{"orders":[]}`, true
		}
	})

	// The full pass asks again and the server cannot answer.
	p.later(20 * time.Minute)
	if state := orderState(t, p.i); !state.OwnerPending {
		t.Fatalf("a failed owner question was not kept: %+v", state)
	}
	// The question is not an inbox write: the inbox stays as it is.
	p.requirePayload("while the question is open")

	// The watcher restarts and a copy of the save comes and goes. The retry time
	// is long over, and the character of the save did not change.
	p.w = setupWatcher()
	writeTestFile(t, savedFile(p.clients[0], "copy"), identitySave("valid-install-owner", "Alder", identityBase-3600, "", false))
	p.later(time.Minute)
	p.later(time.Minute)
	requireInboxEmpty(t, p.inbox("owner"), "while a copy exists")
	if err := os.Remove(savedFile(p.clients[0], "copy")); err != nil {
		t.Fatal(err)
	}
	asked := p.s.owners()
	sent := len(p.s.writes())
	p.later(time.Minute)

	// The save is alone again and the server still cannot answer: the question
	// was asked once more, nothing was sent, and nothing was published.
	if p.s.owners() == asked {
		t.Fatal("the owner question was not asked again after the copy went")
	}
	if state := orderState(t, p.i); !state.OwnerPending || state.Binding == nil {
		t.Fatalf("the open question ended without an answer: %+v", state)
	}
	requireInboxEmpty(t, p.inbox("owner"), "before the server answered")
	if len(p.s.writes()) != sent {
		t.Fatal("a command was sent before the server answered")
	}

	// The same pending question survives one more restart, and the answer decides.
	p.w = setupWatcher()
	owner.Store(http.StatusOK)
	p.later(10 * time.Minute)
	if state := orderState(t, p.i); state.OwnerPending || state.Binding == nil {
		t.Fatalf("the answer did not settle the question: %+v", state)
	}
	p.requirePayload("after the answer")
}

func TestAnOwnerQuestionThatIsRefusedAfterARestartEndsTheBinding(t *testing.T) {
	p := newAutoPass(t, "Alder")
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	var owner atomic.Int32
	owner.Store(http.StatusServiceUnavailable)
	p.s.edit(func(s *orderServer) {
		s.reply = func(_, path string, _ []byte, _ int) (int, string, bool) {
			if path == ordersRoute+"owner" {
				if status := int(owner.Load()); status != http.StatusOK {
					if status == http.StatusForbidden {
						return status, `{"error":"not_owned"}`, true
					}
					return status, `{"error":"retry"}`, true
				}
			}
			return http.StatusOK, `{"orders":[]}`, true
		}
	})
	p.later(20 * time.Minute)
	if !orderState(t, p.i).OwnerPending {
		t.Fatal("the failed question was not kept")
	}
	p.w = setupWatcher()
	owner.Store(http.StatusForbidden)
	p.later(time.Minute)
	state := orderState(t, p.i)
	if state.Binding != nil || state.OwnerPending {
		t.Fatalf("a refusal after a restart must end the binding and the question: %+v", state)
	}
	requireInboxEmpty(t, p.inbox("owner"), "after the refusal")
}

func TestAChangedCharacterAndAPendingQuestionPutTheInboxInDoubtWithoutARequest(t *testing.T) {
	p := newAutoPass(t, "Alder")
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	state := orderState(t, p.i)
	save := savedFile(p.clients[0], "owner")
	known := map[string]int{"valid-install-owner": 1}
	location := map[string]string{"valid-install-owner": save}
	same := inboxEvidence{installs: known, locations: location, characters: map[string]string{save: "Alder"}}
	moved := inboxEvidence{installs: known, locations: location, characters: map[string]string{save: "Cedar"}}
	gone := inboxEvidence{installs: known, locations: location, characters: map[string]string{}}

	for name, ev := range map[string]inboxEvidence{"another character": moved, "no current character": gone} {
		if err := publishInbox(&state, p.clients, ev); err != nil {
			t.Fatal(err)
		}
		requireInboxEmpty(t, p.inbox("owner"), name)
		if err := publishInbox(&state, p.clients, same); err != nil {
			t.Fatal(err)
		}
		p.requirePayload("with the proved character again")
	}

	// A pending question holds the inbox: nothing is added and nothing is taken.
	cache, err := os.ReadFile(p.inbox("owner"))
	if err != nil {
		t.Fatal(err)
	}
	state.OwnerPending = true
	if err := os.Remove(p.inbox("owner")); err != nil {
		t.Fatal(err)
	}
	if err := publishInbox(&state, p.clients, same); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(p.inbox("owner")); err == nil {
		t.Fatal("an inbox was written while the owner question was open")
	}
	if err := os.WriteFile(p.inbox("owner"), cache, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := publishInbox(&state, p.clients, same); err != nil {
		t.Fatal(err)
	}
	if after, _ := os.ReadFile(p.inbox("owner")); string(after) != string(cache) {
		t.Fatal("a pending question changed the inbox that was there")
	}
	// A copy beats a pending question: the cache goes.
	if err := publishInbox(&state, p.clients, inboxEvidence{installs: map[string]int{"valid-install-owner": 2}}); err != nil {
		t.Fatal(err)
	}
	requireInboxEmpty(t, p.inbox("owner"), "a copy with a pending question")
}

func TestACharacterChangeDuringARetryTimeSetsTheQuestionWithoutAskingTheServer(t *testing.T) {
	p := newAutoPass(t, "Alder")
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	var owner atomic.Int32
	owner.Store(http.StatusOK)
	failOrderRoutes(p.s, &owner)
	p.later(20 * time.Minute)
	p.requireWaiting("after the failed pass")
	asked := p.s.owners()

	// The game saves another character of the same length in the same second,
	// so the proof of the save by size and time still holds.
	path := savedFile(p.clients[0], "owner")
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, path, identitySave("valid-install-owner", "Cedar", identityBase-3600, "", false))
	if err := os.Chtimes(path, info.ModTime(), info.ModTime()); err != nil {
		t.Fatal(err)
	}
	for range 4 {
		p.step()
	}
	p.requireWaiting("the check of the character is not request timing")
	if p.s.owners() != asked {
		t.Fatal("the server was asked inside the retry time")
	}
	if state := orderState(t, p.i); !state.OwnerPending || state.Binding == nil {
		t.Fatalf("a changed character did not put the binding in question: %+v", state)
	}
	requireInboxEmpty(t, p.inbox("owner"), "while the new character is not proved")
}

func TestACharacterChangeDuringCraftRetryStillClearsTheInbox(t *testing.T) {
	p := newAutoPass(t, "Alder")
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	p.requirePayload("before craft retry")
	craft := p.i.Store.LoadInstallerState()
	craft.RetryAt = p.now.Add(time.Minute)
	if err := p.i.Store.SaveInstallerState(craft); err != nil {
		t.Fatal(err)
	}
	asked := p.s.owners()
	p.save("owner", "valid-install-owner", "Cedar")
	for range 3 {
		p.step()
	}
	if p.s.owners() != asked || !orderState(t, p.i).OwnerPending {
		t.Fatal("craft retry did not retain the local ownership question")
	}
	requireInboxEmpty(t, p.inbox("owner"), "during craft retry")
}

func TestANamedWithdrawalAndAPublishLeaveTheCacheOfAnotherInstallAlone(t *testing.T) {
	p := newAutoPass(t, "Alder")
	front := newFrontServer(t, p.s)
	front.use(p.i)
	p.save("owner", "valid-install-owner", "Alder")
	p.save("sibling", "valid-install-sibling", "Birch")
	p.settle()
	binding := bindingOf(t, p.i)

	// An independent configuration of the same client publishes into the sibling
	// account. Its document names its own install.
	foreign := []byte("TigerTeamInboxDB = {\n  [\"payload\"] = \"QMWO1~S~valid-install-sibling~" + strings.Repeat("cd", 16) + "~0~0\\nEND\\n\",\n  [\"binding_epoch\"] = 5,\n}\n")
	if _, err := update.WriteInbox(p.clients[0], "sibling", foreign, update.Withdrawal{}); err != nil {
		t.Fatal(err)
	}
	for range 4 {
		p.step()
	}
	if got, _ := os.ReadFile(p.inbox("sibling")); string(got) != string(foreign) {
		t.Fatalf("a publish of another installer emptied the cache of its account: %q", got)
	}

	// The key is refused. The binding of this installer ends.
	front.revoked.Store(true)
	p.now = p.now.Add(20 * time.Minute)
	_, _ = p.i.watchStep(context.Background(), p.w, p.now)
	requireHelperWithdraws(t, p.clients[0], "valid-install-owner", binding.Epoch, "the ended install")
	if got, _ := os.ReadFile(p.inbox("sibling")); string(got) != string(foreign) {
		t.Fatalf("a named withdrawal changed the cache of another install: %q", got)
	}
	if record := helperWithdrawals(t, p.clients[0]); len(record) != 1 {
		t.Fatalf("the helper names more than the ended install: %v", record)
	}
	if got := requireWithdrawnMarker(t, p.inbox("owner"), binding.Epoch, "the ended install"); got < binding.Epoch {
		t.Fatal("no marker")
	}
}

func addClient(t *testing.T, root string) string {
	t.Helper()
	client := filepath.Join(root, "_classic_beta_")
	writeTestFile(t, filepath.Join(wow.AddonDir(client), "TigerQuartermaster.toc"), "## Interface: 16001\n## Version: 0.8.0\n")
	writeTestFile(t, filepath.Join(wow.AddonDir(client), craftDataFile), "-- package placeholder\n")
	return client
}

func TestAKeyThatRotatesWithAnotherWoWFolderWithdrawsTheOldFolderToo(t *testing.T) {
	s := startOrderServer(t)
	i, clients := orderPC(t, s)
	oldClient := clients[0]
	// The old key bound an account of the old folder and its inbox is there.
	old := config.NewOrdersState(keyID(otherKey))
	old.EpochFloor = 700
	old.Binding = &config.Binding{InstallID: "valid-install-owner", AccountID: "owner", KeyID: old.KeyID, BindingID: strings.Repeat("ab", 16), Epoch: 700}
	if err := i.Store.SaveOrdersState(old); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, savedFile(oldClient, "owner"), orderSave("valid-install-owner", strings.Repeat("ab", 16), true))
	writeTestFile(t, savedFile(oldClient, "sibling"), orderSave("valid-install-sibling", "", false))
	private := []byte("TigerTeamInboxDB = {\n  [\"payload\"] = \"QMWO1~S~valid-install-owner~" + strings.Repeat("ab", 16) + "~0~0\\nEND\\n\",\n}\n")
	if _, err := update.WriteInbox(oldClient, "owner", private, update.Withdrawal{}); err != nil {
		t.Fatal(err)
	}
	other := []byte("TigerTeamInboxDB = {\n  [\"payload\"] = \"QMWO1~S~valid-install-sibling~" + strings.Repeat("ef", 16) + "~0~0\\nEND\\n\",\n}\n")
	if err := os.WriteFile(inboxFileOf(oldClient, "sibling"), other, 0o600); err != nil {
		t.Fatal(err)
	}

	// A new install selects another WoW folder.
	newRoot := realTempDir(t)
	newClient := addClient(t, newRoot)
	i.WoWPath = newRoot
	newClients, err := i.clients()
	if err != nil || len(newClients) != 1 {
		t.Fatalf("the new folder: %v %v", newClients, err)
	}
	if err := i.keep(testKey, newClients); err != nil {
		t.Fatal(err)
	}

	requireWithdrawnMarker(t, inboxFileOf(oldClient, "owner"), 700, "the old folder after a key rotation")
	requireHelperWithdraws(t, oldClient, "valid-install-owner", 700, "the old folder after a key rotation")
	if got, _ := os.ReadFile(inboxFileOf(oldClient, "sibling")); string(got) != string(other) {
		t.Fatalf("the cache of another install in the old folder changed: %q", got)
	}
	if _, err := os.Stat(inboxFolderOf(newClient)); err == nil {
		t.Fatal("the withdrawal made an inbox in the new folder")
	}
}

func TestAReplacementKeyRecoversFromRevocationAfterOrderStateLoss(t *testing.T) {
	p := newAutoPass(t, "Alder")
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	if err := p.i.Store.DeleteOrdersState(); err != nil {
		t.Fatal(err)
	}
	if _, err := p.i.withdrawOrders(p.clients, p.now); err != nil {
		t.Fatal(err)
	}
	if err := p.i.Store.DeleteInstaller(); err != nil {
		t.Fatal(err)
	}
	if err := p.i.keep(otherKey, p.clients); err != nil {
		t.Fatal(err)
	}
	p.w = setupWatcher()
	p.settle()
	if state := orderState(t, p.i); state.Suspended || state.Binding == nil || state.Binding.KeyID != keyID(otherKey) {
		t.Fatal("the replacement key did not get an automatic binding")
	}
	p.requirePayload("with the replacement key")
}

func TestAnUpdateThatSwitchesTheWoWFolderEmptiesTheInboxOfTheOldFolder(t *testing.T) {
	p := newAutoPass(t, "Alder")
	p.save("owner", "valid-install-owner", "Alder")
	p.save("sibling", "valid-install-sibling", "Birch")
	p.settle()
	p.requirePayload("before the switch")
	oldClient := p.clients[0]
	other := []byte("TigerTeamInboxDB = {\n  [\"payload\"] = \"QMWO1~S~valid-install-sibling~" + strings.Repeat("ef", 16) + "~0~0\\nEND\\n\",\n}\n")
	if _, err := update.WriteInbox(oldClient, "sibling", other, update.Withdrawal{}); err != nil {
		t.Fatal(err)
	}
	binding := bindingOf(t, p.i)

	newRoot := realTempDir(t)
	addClient(t, newRoot)
	p.i.WoWPath = newRoot
	p.i.Out = &strings.Builder{}
	release, err := p.i.Lock(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	helper := filepath.Join(inboxFolderOf(oldClient), update.InboxName+".lua")
	raw, err := os.ReadFile(helper)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(helper); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(helper, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := p.i.Update(context.Background()); !errors.Is(err, update.ErrUnsafeInbox) {
		t.Fatalf("update must report failed cleanup: %v", err)
	}
	saved, err := p.i.Store.LoadInstaller()
	if err != nil || saved.WoWPath == newRoot {
		t.Fatalf("the failed update lost the previous folder: %q, %v", saved.WoWPath, err)
	}
	if err := os.Remove(helper); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(helper, raw, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := p.i.Update(context.Background()); err != nil {
		t.Fatalf("update: %v", err)
	}
	saved, err = p.i.Store.LoadInstaller()
	if err != nil || saved.WoWPath != newRoot {
		t.Fatalf("the folder was not saved: %+v %v", saved, err)
	}
	requireInboxEmpty(t, p.inbox("owner"), "the old folder after the switch")
	if got, _ := os.ReadFile(inboxFileOf(oldClient, "sibling")); string(got) != string(other) {
		t.Fatalf("the cache of another install in the old folder changed: %q", got)
	}
	if now := bindingOf(t, p.i); *now != *binding {
		t.Fatalf("a switch of the folder changed the binding: %+v was %+v", now, binding)
	}
}
