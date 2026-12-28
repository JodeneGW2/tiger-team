package installer

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/orders"
)

const identityBase = 1795651210

// identitySave is a save with a work order outbox and, when name is not empty,
// the guild character that the addon saw in the roster.
func identitySave(install, name string, at int64, binding string, optIn bool, commands ...string) string {
	identity := ""
	if name != "" {
		identity = fmt.Sprintf(`["identity"]={["v"]=1,["name"]=%q,["realm"]="Forever",["guild"]="Tiger Team",["at"]=%d},`, name, at)
	}
	table := ""
	if optIn || binding != "" {
		table = fmt.Sprintf(`["orders"]={["v"]=1,["opt_in"]=%t,["binding_id"]=%q,["queue"]={%s}},`, optIn, binding, strings.Join(commands, ","))
	}
	return fmt.Sprintf(`TigerQuartermasterDB={%s%s["install_id"]=%q}`, identity, table, install)
}

// autoPass is a member with a started watcher and a server that knows which
// characters the member owns.
type autoPass struct {
	*inboxPass
}

func newAutoPass(t *testing.T, owned ...string) *autoPass {
	t.Helper()
	s := startOrderServer(t)
	s.edit(func(s *orderServer) {
		s.owned = map[string]bool{}
		for _, name := range owned {
			s.owned[strings.ToLower(name)] = true
		}
	})
	i, clients, _ := bindPC(t, s)
	return &autoPass{&inboxPass{t: t, s: s, i: i, clients: clients, w: setupWatcher(), now: time.Unix(identityBase, 0)}}
}

func (p *autoPass) save(account, install, name string) {
	p.t.Helper()
	path := savedFile(p.clients[0], account)
	writeTestFile(p.t, path, identitySave(install, name, identityBase-3600, "", false))
	if err := os.Chtimes(path, p.now, p.now); err != nil {
		p.t.Fatal(err)
	}
}

func (p *autoPass) settle() {
	p.t.Helper()
	p.step()
	p.step()
	p.step()
}

// later moves the clock past the full pass of the watcher and runs it.
func (p *autoPass) later(d time.Duration) {
	p.t.Helper()
	p.now = p.now.Add(d)
	p.step()
	p.step()
}

func (p *autoPass) requireNoBinding() {
	p.t.Helper()
	if binding := orderState(p.t, p.i).Binding; binding != nil {
		p.t.Fatalf("an account was bound: %+v", binding)
	}
}

func (p *autoPass) requireNoInbox() {
	p.t.Helper()
	matches, _ := filepath.Glob(filepath.Join(p.clients[0], "WTF", "Account", "*", "SavedVariables", "TigerTeamInbox.lua"))
	for _, path := range matches {
		if fields := inboxFields(p.t, path); len(fields) != 0 {
			p.t.Fatalf("%s holds %v", path, fields)
		}
	}
}

func TestAutoBindBindsTheOneOwnedAccountAndHandsItTheCurrentPairing(t *testing.T) {
	p := newAutoPass(t, "Alder Stone")
	p.save("owner", "valid-install-owner", "Alder Stone")
	p.save("sibling", "valid-install-sibling", "Cedar")
	p.settle()

	state := orderState(t, p.i)
	binding := state.Binding
	if binding == nil || !binding.Auto || binding.AccountID != "owner" || binding.InstallID != "valid-install-owner" ||
		binding.Character != "Alder Stone" || binding.KeyID != keyID(testKey) || !wireBindingID.MatchString(binding.BindingID) {
		t.Fatalf("binding %+v", binding)
	}
	if got := p.s.owners(); got != 2 {
		t.Fatalf("the server was asked %d times, want one question for each account", got)
	}
	if len(p.s.writes()) != 0 {
		t.Fatalf("the bootstrap changed an order: %v", p.s.writes())
	}
	fields := inboxFields(t, p.inbox("owner"))
	if fields["pairing"] != "QMWO1~B~valid-install-owner~"+binding.BindingID+"\n" {
		t.Fatalf("pairing %q", fields["pairing"])
	}
	if !strings.HasPrefix(fields["payload"], "QMWO1~S~valid-install-owner~"+binding.BindingID+"~") {
		t.Fatalf("payload %q", fields["payload"])
	}
	if p.s.reads("available") != 1 {
		t.Fatalf("a new binding must read the lists once: %d", p.s.reads("available"))
	}
	if _, err := os.Stat(p.inbox("sibling")); err == nil {
		t.Fatal("the sibling account got an inbox")
	}

	// A repeat of the pass asks nobody and changes nothing.
	p.later(time.Minute)
	if p.s.owners() != 2 || orderState(t, p.i).Binding.BindingID != binding.BindingID {
		t.Fatal("a repeat pass asked again or changed the epoch")
	}
}

func TestAutoBindDiscordOrderReachesTheInboxAndAWowCreateLandsOnce(t *testing.T) {
	p := newAutoPass(t, "Alder")
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	binding := orderState(t, p.i).Binding

	// An order that a member made in Discord is in the member's own list.
	made := testOrder(orderID, "open", memberID, nil)
	p.s.edit(func(s *orderServer) { s.lists["requested"] = []orders.Order{made} })
	p.later(20 * time.Minute)
	if payload := inboxFields(t, p.inbox("owner"))["payload"]; !strings.Contains(payload, "\nO~requested~"+orderID+"~open~") {
		t.Fatalf("the Discord order is not in the inbox:\n%s", payload)
	}

	// The addon imports the pairing from the inbox and the member creates an
	// order in the game. The next save carries the epoch and the command.
	create := createCommand("cmd-"+binding.BindingID+"-1", "rq-"+binding.BindingID+"-1", "Flask of the Titans", orderNote)
	writeTestFile(t, savedFile(p.clients[0], "owner"), identitySave("valid-install-owner", "Alder", identityBase-3600, binding.BindingID, true, create))
	p.later(21 * time.Minute)
	if len(p.s.writes()) != 1 || p.s.writes()[0] != "POST /api/addon/orders" {
		t.Fatalf("the game order was not sent once: %v", p.s.writes())
	}

	// Repeat passes and a restart of the watcher send nothing again.
	p.later(25 * time.Minute)
	p.w = setupWatcher()
	p.later(50 * time.Minute)
	if len(p.s.writes()) != 1 {
		t.Fatalf("the game order was sent again: %v", p.s.writes())
	}
	if p.s.owners() <= 1 {
		t.Fatal("the bound account was not rechecked on refresh")
	}
	if payload := inboxFields(t, p.inbox("owner"))["payload"]; !strings.Contains(payload, "\nR~cmd-"+binding.BindingID+"-1~applied~~"+createdOrderID+"~create~rq-"+binding.BindingID+"-1:") {
		t.Fatalf("the receipt is not in the inbox:\n%s", payload)
	}
}

func TestAutoBindSiblingAndUnownedAccountsReceiveNothing(t *testing.T) {
	p := newAutoPass(t)
	p.save("one", "valid-install-one", "Cedar")
	p.save("two", "valid-install-two", "Dune")
	p.settle()
	p.requireNoBinding()
	p.requireNoInbox()
	if len(p.s.writes()) != 0 {
		t.Fatalf("an unowned account sent a command: %v", p.s.writes())
	}
	asked := p.s.owners()
	if asked != 2 {
		t.Fatalf("asked %d times", asked)
	}
	// A refused character is not asked about again before its time is up.
	p.later(5 * time.Minute)
	p.later(20 * time.Minute)
	if p.s.owners() != asked {
		t.Fatalf("a refused character was asked about again: %d", p.s.owners())
	}
	for _, account := range []string{"one", "two"} {
		if _, err := os.Stat(p.inbox(account)); err == nil {
			t.Fatalf("account %s got an inbox", account)
		}
	}
}

func TestAutoBindFailsClosedForAnIdentityThatIsNotCurrentAndPlain(t *testing.T) {
	stale := identityBase - int64((orders.IdentityMaxAge+time.Hour)/time.Second)
	cases := map[string]string{
		"stale":     identitySave("valid-install-owner", "Alder", stale, "", false),
		"future":    identitySave("valid-install-owner", "Alder", identityBase+3600, "", false),
		"hyphen":    identitySave("valid-install-owner", "Al-der", identityBase-60, "", false),
		"tilde":     identitySave("valid-install-owner", "Al~der", identityBase-60, "", false),
		"no name":   identitySave("valid-install-owner", "", identityBase-60, "", false),
		"no guild":  strings.Replace(identitySave("valid-install-owner", "Alder", identityBase-60, "", false), "Tiger Team", "Other Guild", 1),
		"version 2": strings.Replace(identitySave("valid-install-owner", "Alder", identityBase-60, "", false), `["v"]=1`, `["v"]=2`, 1),
		"no realm":  strings.Replace(identitySave("valid-install-owner", "Alder", identityBase-60, "", false), `["realm"]="Forever",`, "", 1),
		"no time":   strings.Replace(identitySave("valid-install-owner", "Alder", identityBase-60, "", false), `["at"]=1795651150`, `["at"]="soon"`, 1),
		"long name": identitySave("valid-install-owner", strings.Repeat("a", 49), identityBase-60, "", false),
	}
	for name, content := range cases {
		t.Run(name, func(t *testing.T) {
			p := newAutoPass(t, "Alder", strings.Repeat("a", 49))
			writeTestFile(t, savedFile(p.clients[0], "owner"), content)
			p.settle()
			p.requireNoBinding()
			p.requireNoInbox()
			if p.s.owners() != 0 {
				t.Fatalf("a game identity that is not valid reached the server: %d", p.s.owners())
			}
		})
	}
}

func TestAutoBindFailsClosedForARepeatedInstallID(t *testing.T) {
	p := newAutoPass(t, "Alder", "Birch")
	p.save("one", "valid-install-same", "Alder")
	p.save("two", "valid-install-same", "Birch")
	p.save("three", "valid-install-three", "Cedar")
	p.settle()
	p.requireNoBinding()
	if got := p.s.owners(); got != 1 {
		t.Fatalf("only the account with its own install ID may be asked about: %d", got)
	}
	p.requireNoInbox()
}

func TestAutoBindFailsClosedWhenTwoAccountsAreTheMembers(t *testing.T) {
	p := newAutoPass(t, "Alder", "Birch")
	p.save("one", "valid-install-one", "Alder")
	p.save("two", "valid-install-two", "Birch")
	p.settle()
	p.requireNoBinding()
	p.requireNoInbox()
	asked := p.s.owners()
	p.later(time.Minute)
	if p.s.owners() != asked {
		t.Fatal("an ambiguous pair was asked about again at once")
	}
}

func TestAutoBindFailsClosedForALinkedOrUnstableSave(t *testing.T) {
	t.Run("link", func(t *testing.T) {
		p := newAutoPass(t, "Alder")
		p.save("owner", "valid-install-owner", "Alder")
		elsewhere := filepath.Join(t.TempDir(), "elsewhere")
		writeTestFile(t, filepath.Join(elsewhere, "SavedVariables", "TigerQuartermaster.lua"), identitySave("valid-install-other", "Alder", identityBase-60, "", false))
		mustLink(t, elsewhere, filepath.Join(p.clients[0], "WTF", "Account", "linked"))
		p.settle()
		p.requireNoBinding()
		if p.s.owners() != 0 {
			t.Fatalf("a link let a save be read: %d", p.s.owners())
		}
	})
	t.Run("unstable", func(t *testing.T) {
		p := newAutoPass(t, "Alder")
		path := savedFile(p.clients[0], "owner")
		for n := range 4 {
			writeTestFile(t, path, identitySave("valid-install-owner", "Alder", identityBase-3600, "", false)+strings.Repeat(" ", n+1))
			p.step()
		}
		p.requireNoBinding()
		if p.s.owners() != 0 {
			t.Fatalf("a save that kept changing reached the server: %d", p.s.owners())
		}
	})
}

func TestAutoBindLeavesABindingOfTheBindCommandAlone(t *testing.T) {
	p := newAutoPass(t, "Alder", "Cedar")
	writeTestFile(t, savedFile(p.clients[0], "owner"), identitySave("valid-install-owner", "Cedar", identityBase-3600, "", false))
	writeTestFile(t, savedFile(p.clients[0], "sibling"), identitySave("valid-install-sibling", "Alder", identityBase-3600, "", false))
	if err := p.i.BindOrders(context.Background(), "valid-install-owner"); err != nil {
		t.Fatal(err)
	}
	binding := bindingOf(t, p.i)
	if binding.Auto || binding.Character != "" {
		t.Fatalf("the bind command made an automatic binding: %+v", binding)
	}
	writeTestFile(t, savedFile(p.clients[0], "owner"), identitySave("valid-install-owner", "Cedar", identityBase-3600, binding.BindingID, true))
	p.settle()
	p.later(30 * time.Minute)
	if p.s.owners() != 0 {
		t.Fatalf("a manual binding asked the server about a character: %d", p.s.owners())
	}
	if got := bindingOf(t, p.i); *got != *binding {
		t.Fatalf("the manual binding changed: %+v", got)
	}
	fields := inboxFields(t, p.inbox("owner"))
	if _, hasPairing := fields["pairing"]; hasPairing || fields["payload"] == "" {
		t.Fatalf("a manual binding got %v", fields)
	}
	if _, err := os.Stat(p.inbox("sibling")); err == nil {
		t.Fatal("the sibling account got an inbox")
	}
}

func TestAutoBindOldQueuedCommandsOfAnUnpairedSaveAreNeverSent(t *testing.T) {
	p := newAutoPass(t, "Alder")
	old := createCommand("cmd-legacy-0001", "rq-legacy-0001", "Flask of the Titans", orderNote)
	writeTestFile(t, savedFile(p.clients[0], "owner"), identitySave("valid-install-owner", "Alder", identityBase-3600, "", true, old))
	p.settle()
	p.later(30 * time.Minute)
	binding := bindingOf(t, p.i)
	if len(p.s.writes()) != 0 {
		t.Fatalf("a command of an unpaired save was sent: %v", p.s.writes())
	}
	// Another epoch in the save is not the epoch of the binding.
	writeTestFile(t, savedFile(p.clients[0], "owner"), identitySave("valid-install-owner", "Alder", identityBase-3600, strings.Repeat("a", 32), true, old))
	p.later(time.Minute)
	if len(p.s.writes()) != 0 || len(orderState(t, p.i).Receipts) != 0 {
		t.Fatalf("a command of an old epoch was sent or recorded: %v", p.s.writes())
	}
	if inboxFields(t, p.inbox("owner"))["pairing"] != "QMWO1~B~valid-install-owner~"+binding.BindingID+"\n" {
		t.Fatal("the inbox does not hand over the current pairing")
	}
}

func TestAutoBindNewMemberKeyRemovesTheOldInboxFromFutureUse(t *testing.T) {
	p := newAutoPass(t, "Alder")
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	first := bindingOf(t, p.i)
	if len(inboxFields(t, p.inbox("owner"))) != 3 {
		t.Fatal("the account has no inbox before the rotation")
	}

	// The next member key belongs to a member who owns no character.
	p.s.edit(func(s *orderServer) { s.owned = map[string]bool{} })
	saveKey(t, p.i.Store, otherKey, p.i.WoWPath)
	p.later(time.Minute)
	if orderState(t, p.i).Binding != nil {
		t.Fatalf("the old binding survived a key change: %+v", orderState(t, p.i).Binding)
	}
	p.requireNoInbox()

	// The old epoch is never used again, also when the character is owned later.
	p.s.edit(func(s *orderServer) { s.owned = map[string]bool{"alder": true} })
	p.later(40 * time.Minute)
	second := bindingOf(t, p.i)
	if second.BindingID == first.BindingID || second.KeyID != keyID(otherKey) {
		t.Fatalf("the new key reused the old epoch: %+v", second)
	}
	if fields := inboxFields(t, p.inbox("owner")); fields["pairing"] != "QMWO1~B~valid-install-owner~"+second.BindingID+"\n" {
		t.Fatalf("the inbox of the new key holds %v", fields)
	}
}

func TestAutoBindRevokedKeyEmptiesTheInbox(t *testing.T) {
	p := newAutoPass(t, "Alder")
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	if len(inboxFields(t, p.inbox("owner"))) != 3 {
		t.Fatal("the account has no inbox before the revocation")
	}
	p.s.edit(func(s *orderServer) {
		s.reply = func(string, string, []byte, int) (int, string, bool) { return 401, `{"error":"unauthorized"}`, true }
	})
	p.later(20 * time.Minute)
	if !orderState(t, p.i).Suspended {
		t.Fatal("a revoked key did not stop the pass")
	}
	p.requireNoInbox()
}

func TestAutoBindFollowsTheCharacterOfTheBoundAccount(t *testing.T) {
	p := newAutoPass(t, "Alder", "Birch")
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	first := bindingOf(t, p.i)

	// An alt of the same member keeps the epoch.
	p.save("owner", "valid-install-owner", "Birch")
	p.later(time.Minute)
	got := bindingOf(t, p.i)
	if got.BindingID != first.BindingID || got.Character != "Birch" {
		t.Fatalf("an owned alt changed the epoch or was not followed: %+v", got)
	}

	// A character that the member does not own ends the binding and its inbox.
	p.save("owner", "valid-install-owner", "Cedar")
	p.later(time.Minute)
	p.requireNoBinding()
	p.requireNoInbox()
	p.later(40 * time.Minute)
	p.requireNoBinding()
}

func TestAutoBindEndsWhenTheAccountLosesItsIdentity(t *testing.T) {
	p := newAutoPass(t, "Alder")
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	binding := bindingOf(t, p.i)
	writeTestFile(t, savedFile(p.clients[0], "owner"), identitySave(binding.InstallID, "", identityBase, binding.BindingID, true))
	p.later(time.Minute)
	p.requireNoBinding()
	p.requireNoInbox()
}

func TestAutoBindRechecksAnUnchangedCharacterOnRefresh(t *testing.T) {
	p := newAutoPass(t, "Alder")
	p.save("owner", "valid-install-owner", "Alder")
	p.settle()
	_ = bindingOf(t, p.i)
	p.s.edit(func(s *orderServer) { delete(s.owned, "alder") })
	p.later(20 * time.Minute)
	p.requireNoBinding()
	p.requireNoInbox()
}

func TestAutoBindWaitsWhenTheServerCannotAnswer(t *testing.T) {
	for name, status := range map[string]int{"old backend": 404, "rate limit": 429, "server error": 503} {
		t.Run(name, func(t *testing.T) {
			p := newAutoPass(t, "Alder")
			p.s.edit(func(s *orderServer) {
				s.reply = func(method, path string, _ []byte, _ int) (int, string, bool) {
					if path == "/api/addon/orders/owner" {
						return status, `{}`, true
					}
					return 200, `{"orders":[]}`, true
				}
			})
			p.save("owner", "valid-install-owner", "Alder")
			p.settle()
			p.requireNoBinding()
			p.requireNoInbox()
			if state := orderState(t, p.i); state.RetryAt.IsZero() || state.LastError == "" {
				t.Fatalf("a failed question left no retry time: %+v", state)
			}
			asked := p.s.owners()
			p.step()
			p.step()
			if p.s.owners() != asked {
				t.Fatal("a failed question was repeated before its retry time")
			}

			// When the server answers again, the question is asked without a new save.
			p.s.edit(func(s *orderServer) { s.reply = nil })
			p.later(2 * time.Hour)
			if binding := orderState(t, p.i).Binding; binding == nil || binding.AccountID != "owner" {
				t.Fatalf("the account was not bound after the server recovered: %+v", binding)
			}
		})
	}
}
