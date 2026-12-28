package installer

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
)

// gearSave is a saved file with a gear row and no crafts. enchant is the enchant id of the chest.
func gearSave(owner string, at, enchant int) string {
	name := ""
	flag := "true"
	if enchant > 0 {
		name = `["enchant_name"]="Greater Stats +4",`
		flag = "false"
	}
	key := strings.ToLower(owner) + "-forever"
	return fmt.Sprintf(`TigerQuartermasterDB={["install_id"]="valid-install-gear",["guild_sync"]={["v"]=1,["guild"]="Tiger Team",["members"]={[%q]=true}},["gear"]={["v"]=1,["own"]={[%q]={
		["character"]=%q,["scanned_at"]=%d,["rows"]={
			{["slot"]=2,["item_id"]=101,["item_name"]="Amulet",["quality"]=3,["enchant_id"]=0,["can_enchant"]=false,["missing_enchant"]=false},
			{["slot"]=5,["item_id"]=102,["item_name"]="Chestplate",["quality"]=4,["enchant_id"]=%d,%s["can_enchant"]=true,["missing_enchant"]=%s},
		}}}}}`, key, key, owner+"-Forever", at, enchant, name, flag)
}

func sentGear(s *craftServer) []api.RowsRequest {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.gear)
}

func TestWatcherSendsGearRowsOnceAndAgainOnlyOnAChange(t *testing.T) {
	s := startCraftServer(t)
	i, clients := craftPC(t, s)
	w := setupWatcher()
	now := time.Unix(1795651210, 0)
	writeTestFile(t, savedFile(clients[0], "one"), gearSave("Alder", 1795651200, 0))
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))

	sent := sentGear(s)
	if len(sent) != 1 || len(sent[0].Observations) != 1 {
		t.Fatalf("expected one gear request with one row, got %v", sent)
	}
	want := `{"character":"Alder","scanned_at":1795651200,"rows":[` +
		`{"slot":2,"item_id":101,"item_name":"Amulet","quality":3,"enchant_id":0,"enchant_name":null,"can_enchant":false,"missing_enchant":false},` +
		`{"slot":5,"item_id":102,"item_name":"Chestplate","quality":4,"enchant_id":0,"enchant_name":null,"can_enchant":true,"missing_enchant":true}]}`
	if string(sent[0].Observations[0]) != want {
		t.Fatalf("unexpected row:\n%s\nwant\n%s", sent[0].Observations[0], want)
	}
	if len(sentTalents(s)) != 0 {
		t.Fatal("a gear row went to the talent route")
	}

	// Another sample with no change, and a new watcher after a restart, send nothing.
	step(t, i, w, now.Add(2*sampleEvery))
	restarted := setupWatcher()
	step(t, i, restarted, now.Add(3*sampleEvery))
	step(t, i, restarted, now.Add(4*sampleEvery))
	if len(sentGear(s)) != 1 {
		t.Fatal("an unchanged row was sent again")
	}

	// A new enchant is a change.
	bumpFile(t, savedFile(clients[0], "one"), gearSave("Alder", 1795651260, 1891), time.Minute)
	step(t, i, w, now.Add(5*sampleEvery))
	step(t, i, w, now.Add(6*sampleEvery))
	sent = sentGear(s)
	if len(sent) != 2 || !strings.Contains(string(sent[1].Observations[0]), `"scanned_at":1795651260`) || !strings.Contains(string(sent[1].Observations[0]), `"enchant_name":"Greater Stats +4"`) {
		t.Fatalf("the change was not sent: %v", sent)
	}
	if i.Store.LoadInstallerState().LastError != "" {
		t.Fatalf("unexpected problem %q", i.Store.LoadInstallerState().LastError)
	}
}

func TestWatcherSendsTalentsAndGearOfOneSaveToTheirOwnRoutes(t *testing.T) {
	s := startCraftServer(t)
	i, clients := craftPC(t, s)
	w := setupWatcher()
	now := time.Unix(1795651210, 0)
	talents := talentSave("Alder", 1795651200, 1, 31)
	gear := gearSave("Alder", 1795651200, 0)
	_, gearField, found := strings.Cut(gear, `["gear"]=`)
	if !found {
		t.Fatal("no gear field")
	}
	both := strings.TrimSuffix(talents, "}") + `,["gear"]=` + gearField
	writeTestFile(t, savedFile(clients[0], "one"), both)
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	if len(sentTalents(s)) != 1 || len(sentGear(s)) != 1 {
		t.Fatalf("talents %d requests, gear %d requests", len(sentTalents(s)), len(sentGear(s)))
	}
}

func TestWatcherRetriesAFailedGearRequestAndKeepsCraftSyncRunning(t *testing.T) {
	s := startCraftServer(t)
	s.edit(func(s *craftServer) { s.gearStatus = 503 })
	i, clients := craftPC(t, s)
	w := setupWatcher()
	now := time.Unix(1795651210, 0)
	writeTestFile(t, savedFile(clients[0], "one"), gearSave("Alder", 1795651200, 0))
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	if len(sentGear(s)) != 1 || len(s.sent()) == 0 {
		t.Fatal("the failed gear request must not stop the craft request")
	}
	if i.Store.LoadInstallerState().LastError != "sync_failed" {
		t.Fatalf("the failure was not kept: %q", i.Store.LoadInstallerState().LastError)
	}
	step(t, i, w, now.Add(2*sampleEvery))
	if len(sentGear(s)) != 1 {
		t.Fatal("the row was retried before its delay passed")
	}
	s.edit(func(s *craftServer) { s.gearStatus = 0 })
	step(t, i, w, now.Add(20*time.Minute))
	if len(sentGear(s)) != 2 {
		t.Fatalf("the row was not retried: %d requests", len(sentGear(s)))
	}
	step(t, i, w, now.Add(21*time.Minute))
	if i.Store.LoadInstallerState().LastError != "" || len(sentGear(s)) != 2 {
		t.Fatalf("the row must be delivered once: %q", i.Store.LoadInstallerState().LastError)
	}
}

func TestWatcherRetriesUnownedGearRowsLaterAndSuppressesBadRows(t *testing.T) {
	for _, reason := range []string{"unregistered", "not_owned", "invalid_content"} {
		t.Run(reason, func(t *testing.T) {
			s := startCraftServer(t)
			s.edit(func(s *craftServer) { s.gearReason = reason })
			i, clients := craftPC(t, s)
			w := setupWatcher()
			now := time.Unix(1795651210, 0)
			writeTestFile(t, savedFile(clients[0], "one"), gearSave("Alder", 1795651200, 0))
			step(t, i, w, now)
			step(t, i, w, now.Add(sampleEvery))
			if i.Store.LoadInstallerState().LastError != reason {
				t.Fatalf("the reason was lost: %q", i.Store.LoadInstallerState().LastError)
			}
			early := setupWatcher()
			step(t, i, early, now.Add(20*time.Minute))
			step(t, i, early, now.Add(20*time.Minute+sampleEvery))
			if len(sentGear(s)) != 1 {
				t.Fatal("the row was sent again before 30 minutes")
			}
			s.edit(func(s *craftServer) { s.gearReason = "" })
			late := setupWatcher()
			step(t, i, late, now.Add(40*time.Minute))
			step(t, i, late, now.Add(40*time.Minute+sampleEvery))
			want := 1
			if reason != "invalid_content" {
				want = 2
			}
			if len(sentGear(s)) != want {
				t.Fatalf("%s: %d gear requests, want %d", reason, len(sentGear(s)), want)
			}
		})
	}
}

func TestWatcherSendsNoGearRowThatBreaksARule(t *testing.T) {
	s := startCraftServer(t)
	i, clients := craftPC(t, s)
	bad := strings.Replace(gearSave("Alder", 1795651200, 0), `["quality"]=4`, `["quality"]=9`, 1)
	writeTestFile(t, savedFile(clients[0], "one"), bad)
	now := time.Unix(1795651210, 0)
	w := setupWatcher()
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	if len(sentGear(s)) != 0 {
		t.Fatal("a row with an unknown quality was sent")
	}
	if i.Store.LoadInstallerState().LastError != "invalid_content" {
		t.Fatalf("the problem was not kept: %q", i.Store.LoadInstallerState().LastError)
	}
}

// A gear row with the longest names, in characters that the JSON writer escapes, is the worst case for the size of a request.
func TestGearRowsFitTheRequestLimits(t *testing.T) {
	long := strings.Repeat("<", 120)
	rows := make([]string, 0, 18)
	for slot := 1; slot <= 18; slot++ {
		rows = append(rows, fmt.Sprintf(`{["slot"]=%d,["item_id"]=2147483647,["item_name"]=%q,["quality"]=7,["enchant_id"]=2147483647,["enchant_name"]=%q,["can_enchant"]=true,["missing_enchant"]=false}`, slot, long, long))
	}
	characters := make([]string, 0, 10)
	members := make([]string, 0, 10)
	for n := range 10 {
		owner := fmt.Sprintf("%c%cxx", 'A'+n/26, 'a'+n%26)
		key := strings.ToLower(owner) + "-forever"
		members = append(members, fmt.Sprintf(`[%q]=true`, key))
		characters = append(characters, fmt.Sprintf(`[%q]={["character"]=%q,["scanned_at"]=1795651200,["rows"]={%s}}`, key, owner+"-Forever", strings.Join(rows, ",")))
	}
	save := fmt.Sprintf(`TigerQuartermasterDB={["install_id"]="valid-install-gear",["guild_sync"]={["v"]=1,["guild"]="Tiger Team",["members"]={%s}},["gear"]={["v"]=1,["own"]={%s}}}`, strings.Join(members, ","), strings.Join(characters, ","))

	s := startCraftServer(t)
	i, clients := craftPC(t, s)
	w := setupWatcher()
	now := time.Unix(1795651210, 0)
	writeTestFile(t, savedFile(clients[0], "one"), save)
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	delivered := 0
	for _, req := range sentGear(s) {
		body, err := json.Marshal(req)
		if err != nil || len(body) > api.MaxGearBody || len(req.Observations) > api.MaxGearObservations {
			t.Fatalf("a request of %d rows and %d bytes passes the limits (%v)", len(req.Observations), len(body), err)
		}
		delivered += len(req.Observations)
	}
	if delivered != 10 {
		t.Fatalf("%d of 10 characters were delivered", delivered)
	}
}
