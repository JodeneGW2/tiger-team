package installer

import (
	"context"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
)

// talentSave is a saved file with a talent row and no crafts. points is the Holy tree of group 1.
func talentSave(owner string, at, active, holy int) string {
	key := strings.ToLower(owner) + "-forever"
	return fmt.Sprintf(`TigerQuartermasterDB={["install_id"]="valid-install-talents",["guild_sync"]={["v"]=1,["guild"]="Tiger Team",["members"]={[%q]=true}},["talents"]={["v"]=2,["own"]={[%q]={
		["character"]=%q,["class"]="paladin",["scanned_at"]=%d,["active_group"]=%d,["groups"]={
			{["group"]=1,["trees"]={{["name"]="Holy",["points"]=%d},{["name"]="Protection",["points"]=0},{["name"]="Retribution",["points"]=20}}},
			{["group"]=2,["trees"]={{["name"]="Holy",["points"]=0},{["name"]="Protection",["points"]=11},{["name"]="Retribution",["points"]=40}}},
		}}}}}`, key, key, owner+"-Forever", at, active, holy)
}

// talentSaveMany is a saved file with one talent row for each of `count` characters.
func talentSaveMany(count int) string {
	rows := make([]string, count)
	members := make([]string, count)
	for n := range rows {
		owner := fmt.Sprintf("%c%cxx", 'A'+n/26, 'a'+n%26)
		key := strings.ToLower(owner) + "-forever"
		members[n] = fmt.Sprintf(`[%q]=true`, key)
		rows[n] = fmt.Sprintf(`[%q]={["character"]=%q,["class"]="paladin",["scanned_at"]=1795651200,["active_group"]=1,["groups"]={
			{["group"]=1,["trees"]={{["name"]="Holy",["points"]=31},{["name"]="Protection",["points"]=0},{["name"]="Retribution",["points"]=20}}}}}`,
			key, owner+"-Forever")
	}
	return fmt.Sprintf(`TigerQuartermasterDB={["install_id"]="valid-install-talents",["guild_sync"]={["v"]=1,["guild"]="Tiger Team",["members"]={%s}},["talents"]={["v"]=2,["own"]={%s}}}`,
		strings.Join(members, ","), strings.Join(rows, ","))
}

func sentTalents(s *craftServer) []api.RowsRequest {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.talents)
}

func TestWatcherSendsTalentRowsOnceAndAgainOnlyOnAChange(t *testing.T) {
	s := startCraftServer(t)
	i, clients := craftPC(t, s)
	w := setupWatcher()
	now := time.Unix(1795651210, 0)
	writeTestFile(t, savedFile(clients[0], "one"), talentSave("Alder", 1795651200, 1, 31))
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))

	sent := sentTalents(s)
	if len(sent) != 1 || len(sent[0].Observations) != 1 {
		t.Fatalf("expected one talent request with one row, got %v", sent)
	}
	want := `{"character":"Alder","class":"paladin","scanned_at":1795651200,"active_group":1,"groups":[` +
		`{"group":1,"trees":[{"name":"Holy","points":31},{"name":"Protection","points":0},{"name":"Retribution","points":20}]},` +
		`{"group":2,"trees":[{"name":"Holy","points":0},{"name":"Protection","points":11},{"name":"Retribution","points":40}]}]}`
	if string(sent[0].Observations[0]) != want {
		t.Fatalf("unexpected row:\n%s\nwant\n%s", sent[0].Observations[0], want)
	}

	// Another sample with no change, and a new watcher after a restart, send nothing.
	step(t, i, w, now.Add(2*sampleEvery))
	restarted := setupWatcher()
	step(t, i, restarted, now.Add(3*sampleEvery))
	step(t, i, restarted, now.Add(4*sampleEvery))
	if len(sentTalents(s)) != 1 {
		t.Fatal("an unchanged row was sent again")
	}

	// A swap of the active group is a change.
	path := savedFile(clients[0], "one")
	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, path, talentSave("Alder", 1795651260, 2, 31))
	// The new file has the same size. A fast runner can also give it the same time, so move the time on as the game does.
	if err := os.Chtimes(path, before.ModTime().Add(time.Minute), before.ModTime().Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	step(t, i, w, now.Add(5*sampleEvery))
	step(t, i, w, now.Add(6*sampleEvery))
	sent = sentTalents(s)
	if len(sent) != 2 || !strings.Contains(string(sent[1].Observations[0]), `"scanned_at":1795651260,"active_group":2`) {
		t.Fatalf("the change was not sent: %v", sent)
	}
	if i.Store.LoadInstallerState().LastError != "" {
		t.Fatalf("unexpected problem %q", i.Store.LoadInstallerState().LastError)
	}
}

func TestWatcherRetriesAFailedTalentRequestAndKeepsCraftSyncRunning(t *testing.T) {
	s := startCraftServer(t)
	s.edit(func(s *craftServer) { s.talentStatus = 503 })
	i, clients := craftPC(t, s)
	w := setupWatcher()
	now := time.Unix(1795651210, 0)
	writeTestFile(t, savedFile(clients[0], "one"), talentSave("Alder", 1795651200, 1, 31))
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	if len(sentTalents(s)) != 1 || len(s.sent()) == 0 {
		t.Fatal("the failed talent request must not stop the craft request")
	}
	if i.Store.LoadInstallerState().LastError != "sync_failed" {
		t.Fatalf("the failure was not kept: %q", i.Store.LoadInstallerState().LastError)
	}

	var out strings.Builder
	i.Out = &out
	i.Control = testControl(t)
	i.Status()
	if strings.Contains(out.String(), "Craft observations rejected") || !strings.Contains(out.String(), "sync_failed") {
		t.Fatalf("wrong status for a pending talent request: %s", out.String())
	}

	// Before the retry time, nothing is sent. After it, the row is sent again and the problem is gone.
	step(t, i, w, now.Add(2*sampleEvery))
	if len(sentTalents(s)) != 1 {
		t.Fatal("the row was retried before its delay passed")
	}
	s.edit(func(s *craftServer) { s.talentStatus = 0 })
	step(t, i, w, now.Add(20*time.Minute))
	if len(sentTalents(s)) != 2 {
		t.Fatalf("the row was not retried: %d requests", len(sentTalents(s)))
	}
	step(t, i, w, now.Add(21*time.Minute))
	if i.Store.LoadInstallerState().LastError != "" || len(sentTalents(s)) != 2 {
		t.Fatalf("the row must be delivered once: %q", i.Store.LoadInstallerState().LastError)
	}
}

func TestWatcherRetriesUnownedTalentRowsLaterAndSuppressesBadRows(t *testing.T) {
	for _, reason := range []string{"unregistered", "not_owned", "invalid_content", "future_scan"} {
		t.Run(reason, func(t *testing.T) {
			s := startCraftServer(t)
			s.edit(func(s *craftServer) { s.talentReason = reason })
			i, clients := craftPC(t, s)
			w := setupWatcher()
			now := time.Unix(1795651210, 0)
			writeTestFile(t, savedFile(clients[0], "one"), talentSave("Alder", 1795651200, 1, 31))
			step(t, i, w, now)
			step(t, i, w, now.Add(sampleEvery))
			if i.Store.LoadInstallerState().LastError != reason {
				t.Fatalf("the reason was lost: %q", i.Store.LoadInstallerState().LastError)
			}
			early := setupWatcher()
			step(t, i, early, now.Add(20*time.Minute))
			step(t, i, early, now.Add(20*time.Minute+sampleEvery))
			if len(sentTalents(s)) != 1 {
				t.Fatal("the row was sent again before 30 minutes")
			}
			s.edit(func(s *craftServer) { s.talentReason = "" })
			late := setupWatcher()
			step(t, i, late, now.Add(40*time.Minute))
			step(t, i, late, now.Add(40*time.Minute+sampleEvery))
			want := 1
			if reason == "unregistered" || reason == "not_owned" {
				want = 2
			}
			if len(sentTalents(s)) != want {
				t.Fatalf("%s: %d talent requests, want %d", reason, len(sentTalents(s)), want)
			}
		})
	}
}

func TestWatcherSendsNoTalentRowThatBreaksARule(t *testing.T) {
	s := startCraftServer(t)
	i, clients := craftPC(t, s)
	bad := strings.Replace(talentSave("Alder", 1795651200, 1, 31), `["class"]="paladin"`, `["class"]="deathknight"`, 1)
	writeTestFile(t, savedFile(clients[0], "one"), bad)
	now := time.Unix(1795651210, 0)
	w := setupWatcher()
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	if len(sentTalents(s)) != 0 {
		t.Fatal("a row with an unknown class was sent")
	}
	if i.Store.LoadInstallerState().LastError != "invalid_content" {
		t.Fatalf("the problem was not kept: %q", i.Store.LoadInstallerState().LastError)
	}
}

func TestWatcherBacksOffWhenTalentRequestsKeepFailingAndSendsNoEmptyCraftRequest(t *testing.T) {
	s := startCraftServer(t)
	s.edit(func(s *craftServer) { s.talentStatus = 503 })
	i, clients := craftPC(t, s)
	w := setupWatcher()
	now := time.Unix(1795651210, 0)
	writeTestFile(t, savedFile(clients[0], "one"), talentSave("Alder", 1795651200, 1, 31))
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	crafts := len(s.sent())
	var at []int
	seen := len(sentTalents(s))
	for tick := 2; tick <= 110; tick++ {
		step(t, i, w, now.Add(time.Duration(tick)*sampleEvery))
		if n := len(sentTalents(s)); n != seen {
			seen = n
			at = append(at, tick)
		}
	}
	// Each retry waits longer: 15 s, 30 s, 60 s, ... plus up to 20 % and the 5 s of a tick. In 9 minutes that is 5 or 6 requests, not 35.
	// The 9 minutes end before the next full pass, which sends a craft request on purpose.
	if len(sentTalents(s)) < 4 || len(sentTalents(s)) > 7 {
		t.Fatalf("%d talent requests in 9 minutes, ticks %v", len(sentTalents(s)), at)
	}
	for n := 1; n < min(len(at), 6); n++ {
		first, second := at[n]-at[n-1], 0
		if n+1 < len(at) {
			second = at[n+1] - at[n]
		}
		if n+1 < len(at) && second <= first {
			t.Fatalf("the delay did not grow: gaps %d then %d ticks, ticks %v", first, second, at)
		}
	}
	if len(s.sent()) != crafts {
		t.Fatalf("a pass that ran only for a talent row sent %d empty craft requests", len(s.sent())-crafts)
	}
	state := i.Store.LoadInstallerState()
	if state.Suspended || state.LastError != "sync_failed" {
		t.Fatalf("a 503 must not stop the sync: suspended %t, %q", state.Suspended, state.LastError)
	}
}

func TestWatcherKeepsTheRetryAfterOfATalentRequestThatIsLimited(t *testing.T) {
	s := startCraftServer(t)
	s.edit(func(s *craftServer) { s.talentStatus, s.talentRetryAfter = 429, "600" })
	i, clients := craftPC(t, s)
	w := setupWatcher()
	now := time.Unix(1795651210, 0)
	writeTestFile(t, savedFile(clients[0], "one"), talentSave("Alder", 1795651200, 1, 31))
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	if len(sentTalents(s)) != 1 {
		t.Fatalf("expected one talent request, got %d", len(sentTalents(s)))
	}
	for _, source := range i.Store.LoadInstallerState().Sources {
		for _, ob := range source.Observations {
			if got := ob.RetryAt.Sub(now.Add(sampleEvery)); got < 600*time.Second || got > 601*time.Second {
				t.Fatalf("the retry is %v after the request, want the 600 s of Retry-After", got)
			}
		}
	}
	for tick := 2; tick < 100; tick++ {
		step(t, i, w, now.Add(time.Duration(tick)*sampleEvery))
	}
	if len(sentTalents(s)) != 1 {
		t.Fatalf("the row was sent again before the Retry-After time: %d requests", len(sentTalents(s)))
	}
	s.edit(func(s *craftServer) { s.talentStatus, s.talentRetryAfter = 0, "" })
	step(t, i, w, now.Add(11*time.Minute))
	if len(sentTalents(s)) != 2 {
		t.Fatalf("the row was not sent after the Retry-After time: %d requests", len(sentTalents(s)))
	}
}

func TestWatcherStopsOnARevokedKeyOfATalentRequest(t *testing.T) {
	s := startCraftServer(t)
	s.edit(func(s *craftServer) { s.talentStatus = 401 })
	i, clients := craftPC(t, s)
	w := setupWatcher()
	now := time.Unix(1795651210, 0)
	writeTestFile(t, savedFile(clients[0], "one"), talentSave("Alder", 1795651200, 1, 31))
	step(t, i, w, now)
	if _, err := i.watchStep(context.Background(), w, now.Add(sampleEvery)); err == nil {
		t.Fatal("a refused key must give an error")
	}
	state := i.Store.LoadInstallerState()
	if !state.Suspended || state.LastError != "unauthorized" {
		t.Fatalf("the key was not stopped: suspended %t, %q", state.Suspended, state.LastError)
	}
	crafts, talents := len(s.sent()), len(sentTalents(s))
	for tick := 2; tick < 40; tick++ {
		step(t, i, w, now.Add(time.Duration(tick)*sampleEvery))
	}
	if len(s.sent()) != crafts || len(sentTalents(s)) != talents {
		t.Fatalf("requests went on after a 401: crafts %d to %d, talents %d to %d", crafts, len(s.sent()), talents, len(sentTalents(s)))
	}
}

func TestWatcherDoesNotRecordAFailureWhenTheRequestIsCancelled(t *testing.T) {
	s := startCraftServer(t)
	i, clients := craftPC(t, s)
	w := setupWatcher()
	now := time.Unix(1795651210, 0)
	writeTestFile(t, savedFile(clients[0], "one"), talentSave("Alder", 1795651200, 1, 31))
	step(t, i, w, now)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := i.watchStep(ctx, w, now.Add(sampleEvery)); err == nil {
		t.Fatal("a stop must end the pass with an error")
	}
	for _, source := range i.Store.LoadInstallerState().Sources {
		for key, ob := range source.Observations {
			if ob.Reason == "sync_failed" || !ob.RetryAt.IsZero() {
				t.Fatalf("a stop was recorded as a failure of %s: %+v", key, ob)
			}
		}
	}
	if i.Store.LoadInstallerState().LastError == "sync_failed" {
		t.Fatal("a stop was recorded as sync_failed")
	}
	step(t, i, w, now.Add(2*sampleEvery))
	if len(sentTalents(s)) != 1 {
		t.Fatalf("the row was not sent on the next pass: %d requests", len(sentTalents(s)))
	}
}

func TestWatcherSendsMoreThanTenTalentRowsInSeveralRequests(t *testing.T) {
	s := startCraftServer(t)
	i, clients := craftPC(t, s)
	w := setupWatcher()
	now := time.Unix(1795651210, 0)
	writeTestFile(t, savedFile(clients[0], "one"), talentSaveMany(25))
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	var sizes []int
	seen := map[string]bool{}
	for _, request := range sentTalents(s) {
		sizes = append(sizes, len(request.Observations))
		for _, row := range request.Observations {
			seen[string(row)] = true
		}
	}
	if !slices.Equal(sizes, []int{10, 10, 5}) || len(seen) != 25 {
		t.Fatalf("request sizes %v with %d different rows, want [10 10 5] and 25", sizes, len(seen))
	}
	step(t, i, w, now.Add(2*sampleEvery))
	if len(sentTalents(s)) != 3 {
		t.Fatal("a delivered row was sent again")
	}
}
