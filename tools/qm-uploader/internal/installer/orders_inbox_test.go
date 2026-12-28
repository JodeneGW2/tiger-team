package installer

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/lua"
	"tigerteam.gg/qm-uploader/internal/orders"
	"tigerteam.gg/qm-uploader/internal/update"
	"tigerteam.gg/qm-uploader/internal/wow"
)

func inboxFileOf(client, account string) string {
	return filepath.Join(client, "WTF", "Account", account, "SavedVariables", update.InboxName+".lua")
}

func inboxFolderOf(client string) string {
	return filepath.Join(client, "Interface", "AddOns", update.InboxName)
}

func inboxTable(t *testing.T, path string) *lua.Table {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	globals, err := lua.Parse(raw)
	if err != nil {
		t.Fatalf("the inbox is not valid Lua: %v\n%s", err, raw)
	}
	table, _ := globals[update.InboxGlobal].(*lua.Table)
	if table == nil {
		t.Fatalf("the inbox has no %s table: %s", update.InboxGlobal, raw)
	}
	return table
}

// inboxFields reads the cache file the way the game does and returns its text
// fields. A field that is not text fails the test.
func inboxFields(t *testing.T, path string) map[string]string {
	t.Helper()
	table := inboxTable(t, path)
	fields := map[string]string{}
	for _, name := range []string{"payload", "pairing"} {
		if value, ok := table.Get(name); ok {
			text, isText := value.(string)
			if !isText {
				t.Fatalf("inbox field %s is not text", name)
			}
			fields[name] = text
		}
	}
	if value, ok := table.Get("pairing_epoch"); ok {
		number, isNumber := value.(lua.Number)
		if !isNumber {
			t.Fatal("inbox field pairing_epoch is not a number")
		}
		fields["pairing_epoch"] = string(number)
	}
	// The two epochs of the contract are numbers. inboxNumber reads them.
	counted := len(fields)
	for _, name := range []string{"binding_epoch", "withdrawn_epoch"} {
		if value, ok := table.Get(name); ok {
			if _, isNumber := value.(lua.Number); !isNumber {
				t.Fatalf("inbox field %s is not a number", name)
			}
			counted++
		}
	}
	if counted != len(table.Entries) {
		t.Fatalf("the inbox holds more than the fields of the contract: %v", table.Entries)
	}
	return fields
}

// inboxNumber is the number field of a cache, and false when it has none.
func inboxNumber(t *testing.T, path, name string) (int64, bool) {
	t.Helper()
	table := inboxTable(t, path)
	value, ok := table.Get(name)
	if !ok {
		return 0, false
	}
	number, isNumber := value.(lua.Number)
	if !isNumber {
		t.Fatalf("inbox field %s is not a number", name)
	}
	parsed, err := strconv.ParseInt(string(number), 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	return parsed, true
}

// inboxPayload is the payload of a cache that holds the payload only, as the
// cache of a binding of the bind command does.
func inboxPayload(t *testing.T, path string) string {
	t.Helper()
	fields := inboxFields(t, path)
	if len(fields) != 1 || fields["payload"] == "" {
		t.Fatalf("the inbox holds %v, not one payload", fields)
	}
	return fields["payload"]
}

// inboxPass is a bound member with a started watcher. The save of the bound
// account carries the epoch, so the installer reads it as bound.
type inboxPass struct {
	t       *testing.T
	s       *orderServer
	i       *Installer
	clients []string
	w       *watcher
	now     time.Time
	binding string
}

func newInboxPass(t *testing.T) *inboxPass {
	t.Helper()
	s := startOrderServer(t)
	i, clients, _ := bindPC(t, s)
	one, two := savedFile(clients[0], "owner"), savedFile(clients[0], "sibling")
	writeTestFile(t, one, orderSave("valid-install-owner", "", false))
	writeTestFile(t, two, orderSave("valid-install-sibling", "", false))
	if err := i.BindOrders(context.Background(), "valid-install-owner"); err != nil {
		t.Fatal(err)
	}
	binding := bindingOf(t, i).BindingID
	writeTestFile(t, one, orderSave("valid-install-owner", binding, true))
	p := &inboxPass{t: t, s: s, i: i, clients: clients, w: setupWatcher(), now: time.Unix(1795651210, 0), binding: binding}
	p.step()
	p.step()
	return p
}

func (p *inboxPass) step() {
	p.t.Helper()
	step(p.t, p.i, p.w, p.now)
	p.now = p.now.Add(sampleEvery)
}

func TestInboxPublishesTheBoundAccountOnly(t *testing.T) {
	p := newInboxPass(t)
	sibling := inboxFileOf(p.clients[0], "sibling")
	if _, err := os.Stat(sibling); err == nil {
		t.Fatal("a sibling account got an inbox")
	}

	payload := inboxPayload(t, inboxFileOf(p.clients[0], "owner"))
	state := orderState(t, p.i)
	if want := resultsDocument(state, state.Binding); payload != want {
		t.Fatalf("the inbox is not the results document:\n%q\n%q", payload, want)
	}
	if !strings.HasPrefix(payload, "QMWO1~S~valid-install-owner~"+p.binding+"~") || !strings.HasSuffix(payload, "\nEND\n") {
		t.Fatalf("payload %q", payload)
	}

	// The companion holds fixed text only and is the same for every account.
	toc, err := os.ReadFile(filepath.Join(inboxFolderOf(p.clients[0]), update.InboxName+".toc"))
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range []string{"## Interface: 16001", "## AllowLoadGameType: camelot", "## LoadOnDemand: 1", "## SavedVariables: TigerTeamInboxDB", update.InboxName + ".lua"} {
		if !strings.Contains(string(toc), line+"\n") {
			t.Fatalf("the manifest has no %q:\n%s", line, toc)
		}
	}
	helper, err := os.ReadFile(filepath.Join(inboxFolderOf(p.clients[0]), update.InboxName+".lua"))
	if err != nil {
		t.Fatal(err)
	}
	for _, text := range []string{string(toc), string(helper)} {
		for _, private := range []string{"valid-install", p.binding, "owner", "sibling", testKey} {
			if strings.Contains(text, private) {
				t.Fatalf("a shared file holds %q", private)
			}
		}
	}
	// The client-wide data file and the outbox stay what they were.
	data, err := os.ReadFile(filepath.Join(wow.AddonDir(p.clients[0]), craftDataFile))
	if err != nil || strings.Contains(string(data), "QMWO1") {
		t.Fatalf("the craft data file changed: %v %q", err, data)
	}
	save, err := os.ReadFile(savedFile(p.clients[0], "owner"))
	if err != nil || string(save) != orderSave("valid-install-owner", p.binding, true) {
		t.Fatalf("the outbox changed: %v %q", err, save)
	}
	if info, err := os.Stat(inboxFileOf(p.clients[0], "owner")); err != nil || (runtime.GOOS != "windows" && info.Mode().Perm() != 0o600) {
		t.Fatalf("inbox mode %v %v", info, err)
	}
}

func TestInboxCarriesTheSnapshotOfTheBoundMember(t *testing.T) {
	p := newInboxPass(t)
	p.s.edit(func(s *orderServer) {
		s.lists["available"] = []orders.Order{testOrder(orderID, "open", memberID, nil)}
	})
	p.now = p.now.Add(refreshEvery * 2)
	p.step()
	payload := inboxPayload(t, inboxFileOf(p.clients[0], "owner"))
	if !strings.Contains(payload, "\nO~available~"+orderID+"~open~alchemy~") {
		t.Fatalf("the inbox lacks the available order:\n%s", payload)
	}
	if strings.Contains(payload, orderNote) || strings.Contains(payload, "Flask of the Titans") {
		t.Fatal("the inbox holds free text that is not hexadecimal")
	}
}

func TestInboxIsRepairedAfterTheGameWritesAnOlderCache(t *testing.T) {
	p := newInboxPass(t)
	path := inboxFileOf(p.clients[0], "owner")
	fresh, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	before := len(allRequests(p.s))

	// A reload makes the game write the copy that it loaded. The pass puts the
	// current document back, with no request and no change of the state.
	for name, older := range map[string]string{
		"old copy": "TigerTeamInboxDB = {\n  [\"payload\"] = \"old\"\n}\n",
		"empty":    "",
		"cleared":  "TigerTeamInboxDB = nil\n",
	} {
		if err := os.WriteFile(path, []byte(older), 0o600); err != nil {
			t.Fatal(err)
		}
		p.step()
		got, err := os.ReadFile(path)
		if err != nil || string(got) != string(fresh) {
			t.Fatalf("%s was not repaired: %v %q", name, err, got)
		}
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(inboxFolderOf(p.clients[0])); err != nil {
		t.Fatal(err)
	}
	p.step()
	if got, err := os.ReadFile(path); err != nil || string(got) != string(fresh) {
		t.Fatalf("a missing cache was not written again: %v", err)
	}
	if _, err := os.Stat(filepath.Join(inboxFolderOf(p.clients[0]), update.InboxName+".toc")); err != nil {
		t.Fatalf("the manifest was not written again: %v", err)
	}
	if after := len(allRequests(p.s)); after != before {
		t.Fatalf("a repair made %d requests", after-before)
	}
}

func TestInboxLeavesTheFileAloneWhenItIsCurrent(t *testing.T) {
	p := newInboxPass(t)
	path := inboxFileOf(p.clients[0], "owner")
	first, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	old := time.Unix(1700000000, 0)
	if err := os.Chtimes(path, old, old); err != nil {
		t.Fatal(err)
	}
	p.step()
	p.step()
	second, err := os.Stat(path)
	if err != nil || !second.ModTime().Equal(old) || second.Size() != first.Size() {
		t.Fatalf("a current inbox was written again: %v %v", second, err)
	}
}

func TestInboxNeedsTheBoundSaveOfTheCurrentEpoch(t *testing.T) {
	s := startOrderServer(t)
	i, clients, _ := bindPC(t, s)
	one := savedFile(clients[0], "owner")
	writeTestFile(t, one, orderSave("valid-install-owner", "", false))
	w, now := setupWatcher(), time.Unix(1795651210, 0)

	// No binding: nothing is written, not even the manifest.
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	if _, err := os.Stat(inboxFolderOf(clients[0])); err == nil {
		t.Fatal("an unbound member got an inbox folder")
	}

	// A binding whose pairing the addon did not import: the save has no epoch.
	if err := i.BindOrders(context.Background(), "valid-install-owner"); err != nil {
		t.Fatal(err)
	}
	step(t, i, w, now.Add(2*sampleEvery))
	step(t, i, w, now.Add(3*sampleEvery))
	if _, err := os.Stat(inboxFolderOf(clients[0])); err == nil {
		t.Fatal("a binding that the save did not import got an inbox folder")
	}

	// An old epoch in the save is the same as no pairing.
	writeTestFile(t, one, orderSave("valid-install-owner", strings.Repeat("c", 32), true))
	step(t, i, w, now.Add(4*sampleEvery))
	step(t, i, w, now.Add(5*sampleEvery))
	if _, err := os.Stat(inboxFileOf(clients[0], "owner")); err == nil {
		t.Fatal("a save of an old epoch got an inbox")
	}

	// The save of the epoch starts it.
	writeTestFile(t, one, orderSave("valid-install-owner", bindingOf(t, i).BindingID, true))
	step(t, i, w, now.Add(6*sampleEvery))
	step(t, i, w, now.Add(7*sampleEvery))
	inboxPayload(t, inboxFileOf(clients[0], "owner"))
}

func TestInboxStopsWhenTheBindingMovesToAnotherAccount(t *testing.T) {
	p := newInboxPass(t)
	owner := inboxFileOf(p.clients[0], "owner")
	if err := p.i.BindOrders(context.Background(), "valid-install-sibling"); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, savedFile(p.clients[0], "sibling"), orderSave("valid-install-sibling", bindingOf(t, p.i).BindingID, true))
	p.step()
	p.step()
	if fields := inboxFields(t, owner); len(fields) != 0 {
		t.Fatalf("the inbox of the old account still holds %v", fields)
	}
	payload := inboxPayload(t, inboxFileOf(p.clients[0], "sibling"))
	if !strings.HasPrefix(payload, "QMWO1~S~valid-install-sibling~"+bindingOf(t, p.i).BindingID+"~") {
		t.Fatalf("the new account got %q", payload)
	}
}

func TestInboxGoesToTheClientThatHoldsTheBoundSave(t *testing.T) {
	s := startOrderServer(t)
	i, clients, _ := bindPC(t, s)
	second := filepath.Join(filepath.Dir(clients[0]), "_second_")
	writeTestFile(t, filepath.Join(wow.AddonDir(second), "TigerQuartermaster.toc"), "## Interface: 16001\n## Version: 0.8.0\n")
	writeTestFile(t, savedFile(second, "owner"), orderSave("valid-install-other", "", false))
	writeTestFile(t, savedFile(clients[0], "owner"), orderSave("valid-install-owner", "", false))
	if err := i.BindOrders(context.Background(), "valid-install-owner"); err != nil {
		t.Fatal(err)
	}
	binding := bindingOf(t, i).BindingID
	writeTestFile(t, savedFile(clients[0], "owner"), orderSave("valid-install-owner", binding, true))
	w, now := setupWatcher(), time.Unix(1795651210, 0)
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	inboxPayload(t, inboxFileOf(clients[0], "owner"))
	// The other client has an account of the same folder name and another save.
	for _, path := range []string{inboxFileOf(second, "owner"), inboxFolderOf(second)} {
		if _, err := os.Stat(path); err == nil {
			t.Fatalf("the other client got %s", path)
		}
	}
}

func TestInboxRefusesAnAmbiguousAccount(t *testing.T) {
	root := realTempDir(t)
	clients := []string{filepath.Join(root, "one"), filepath.Join(root, "two")}
	state := config.NewOrdersState(keyID(testKey))
	state.Binding = &config.Binding{InstallID: "valid-install-owner", AccountID: "owner", KeyID: state.KeyID, BindingID: testBinding}
	for _, client := range clients {
		if err := os.MkdirAll(filepath.Join(client, "Interface", "AddOns"), 0o755); err != nil {
			t.Fatal(err)
		}
		writeTestFile(t, savedFile(client, "owner"), "")
		state.Installs[savedFile(client, "owner")] = "valid-install-owner"
		state.Sources[savedFile(client, "owner")], _ = sourceSignature(savedFile(client, "owner"))
	}
	if err := publishInbox(&state, clients, inboxEvidence{}); err != nil {
		t.Fatal(err)
	}
	for _, client := range clients {
		if _, err := os.Stat(inboxFileOf(client, "owner")); err == nil {
			t.Fatal("two clients with the bound save got an inbox")
		}
	}
	delete(state.Installs, savedFile(clients[1], "owner"))
	if err := publishInbox(&state, clients, inboxEvidence{
		installs:  map[string]int{"valid-install-owner": 1},
		locations: map[string]string{"valid-install-owner": savedFile(clients[0], "owner")},
		pairings:  map[string]string{savedFile(clients[0], "owner"): testBinding},
	}); err != nil {
		t.Fatal(err)
	}
	inboxPayload(t, inboxFileOf(clients[0], "owner"))
}

func TestInboxRequiresCurrentEvidenceEvenWithAKnownBinding(t *testing.T) {
	p := newInboxPass(t)
	state := orderState(t, p.i)
	if err := publishInbox(&state, p.clients, inboxEvidence{}); err != nil {
		t.Fatal(err)
	}
	if fields := inboxFields(t, inboxFileOf(p.clients[0], "owner")); fields["payload"] != "" {
		t.Fatal("the inbox still holds results without current account evidence")
	}
}

func TestInboxRejectsProofFromAnotherSave(t *testing.T) {
	p := newInboxPass(t)
	state := orderState(t, p.i)
	ev := inboxEvidence{
		installs:  map[string]int{state.Binding.InstallID: 1},
		locations: map[string]string{state.Binding.InstallID: savedFile(p.clients[0], "sibling")},
	}
	if err := publishInbox(&state, p.clients, ev); err != nil {
		t.Fatal(err)
	}
	requireInboxEmpty(t, p.inbox("owner"), "when the proof points to a sibling save")
}

func TestInboxRejectsARestoredManualSaveWithAnotherPairing(t *testing.T) {
	p := newInboxPass(t)
	path := savedFile(p.clients[0], "owner")
	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	replacement := orderSave("valid-install-owner", strings.Repeat("ef", 16), true)
	if int64(len(replacement)) != before.Size() {
		t.Fatal("the restored save must have the original size")
	}
	writeTestFile(t, path, replacement)
	if err := os.Chtimes(path, before.ModTime(), before.ModTime()); err != nil {
		t.Fatal(err)
	}
	craft := p.i.Store.LoadInstallerState()
	craft.RetryAt = p.now.Add(time.Minute)
	if err := p.i.Store.SaveInstallerState(craft); err != nil {
		t.Fatal(err)
	}
	p.step()
	requireInboxEmpty(t, p.inbox("owner"), "after a same-size restore during craft retry")
}

func TestInboxWaitsForAReplacementSaveToBeVerified(t *testing.T) {
	p := newInboxPass(t)
	client := p.clients[0]
	cache := inboxFileOf(client, "owner")
	state := orderState(t, p.i)
	if err := os.Remove(cache); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, savedFile(client, "owner"), orderSave("other-install-account", "", false))
	if err := publishInbox(&state, p.clients, inboxEvidence{}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(cache); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("a changed account save got an inbox: %v", err)
	}
}

func TestInboxWritesNothingThroughALink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("links need rights on Windows")
	}
	for name, plant := range map[string]func(t *testing.T, client, victim string){
		"the cache file": func(t *testing.T, client, victim string) {
			mustLink(t, filepath.Join(victim, "target.lua"), inboxFileOf(client, "owner"))
		},
		"the inbox folder": func(t *testing.T, client, victim string) {
			mustLink(t, victim, inboxFolderOf(client))
		},
		"the account folder": func(t *testing.T, client, victim string) {
			real := filepath.Join(client, "WTF", "Account", "owner")
			if err := os.Rename(real, filepath.Join(victim, "owner")); err != nil {
				t.Fatal(err)
			}
			mustLink(t, filepath.Join(victim, "owner"), real)
		},
	} {
		t.Run(name, func(t *testing.T) {
			p := newInboxPass(t)
			client := p.clients[0]
			victim := t.TempDir()
			writeTestFile(t, filepath.Join(victim, "target.lua"), "victim\n")
			if err := os.RemoveAll(inboxFolderOf(client)); err != nil {
				t.Fatal(err)
			}
			if err := os.Remove(inboxFileOf(client, "owner")); err != nil {
				t.Fatal(err)
			}
			plant(t, client, victim)
			state := orderState(t, p.i)
			err := publishInbox(&state, p.clients, inboxEvidence{
				installs:  map[string]int{"valid-install-owner": 1},
				locations: map[string]string{"valid-install-owner": savedFile(client, "owner")},
				pairings:  map[string]string{savedFile(client, "owner"): state.Binding.BindingID},
			})
			if !errors.Is(err, update.ErrUnsafeInbox) {
				t.Fatalf("a link was not refused as unsafe: %v", err)
			}
			var written []string
			_ = filepath.WalkDir(victim, func(path string, entry os.DirEntry, walkErr error) error {
				if walkErr == nil && !entry.IsDir() {
					written = append(written, strings.TrimPrefix(path, victim))
				}
				return nil
			})
			// The victim keeps its own files only.
			for _, path := range written {
				if path != "/target.lua" && path != "/owner/SavedVariables/TigerQuartermaster.lua" {
					t.Fatalf("the installer wrote %s", path)
				}
			}
			if got, _ := os.ReadFile(filepath.Join(victim, "target.lua")); string(got) != "victim\n" {
				t.Fatalf("the target of a link changed: %q", got)
			}
		})
	}
}

func mustLink(t *testing.T, target, link string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(link), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, link); err != nil {
		t.Skipf("cannot make a link: %v", err)
	}
}

func TestInboxNeverTouchesTheOutbox(t *testing.T) {
	p := newInboxPass(t)
	save := savedFile(p.clients[0], "owner")
	before, err := os.Stat(save)
	if err != nil {
		t.Fatal(err)
	}
	path := inboxFileOf(p.clients[0], "owner")
	for range 3 {
		if err := os.WriteFile(path, []byte("TigerTeamInboxDB = nil\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		p.step()
	}
	after, err := os.Stat(save)
	if err != nil || !after.ModTime().Equal(before.ModTime()) || after.Size() != before.Size() {
		t.Fatalf("a repair touched the save: %v %v", after, err)
	}
	// A cache that the game wrote does not change the authoritative state.
	if state := orderState(t, p.i); state.Binding == nil || state.Binding.BindingID != p.binding {
		t.Fatalf("the private state changed: %+v", state.Binding)
	}
}

func TestInboxRejectsMissingProofForAZeroSignatureSave(t *testing.T) {
	p := newInboxPass(t)
	state := orderState(t, p.i)
	path := savedFile(p.clients[0], "owner")
	ev := p.w.evidence(p.w.sample(), p.now)
	delete(state.Sources, path)
	writeSave(t, path, "")
	epoch := time.Unix(0, 0)
	if err := os.Chtimes(path, epoch, epoch); err != nil {
		t.Fatal(err)
	}
	if err := publishInbox(&state, p.clients, ev); err != nil {
		t.Fatal(err)
	}
	requireInboxEmpty(t, p.inbox("owner"), "when the saved proof is missing")
}
