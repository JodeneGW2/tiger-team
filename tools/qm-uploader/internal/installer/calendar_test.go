package installer

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/calendar"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/wow"
)

const (
	calInstall  = "valid-install-owner"
	calSignup   = "cmd-signup-0001"
	calWithdraw = "cmd-withdraw-0001"
	calEvent    = "abcdef0123456789"
	calRevision = "k1-0000000000000000000000000000000000000000000000000000000000000001"
)

// calendarScript is the calendar side of a loopback Worker. The snapshot and the answer to each command are set by the test.
type calendarScript struct {
	mu       sync.Mutex
	snapshot func() (int, string)
	action   func(body string, count int) (int, string, bool)
	bodies   []string
	reads    int
}

func (c *calendarScript) sent() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]string(nil), c.bodies...)
}

func (c *calendarScript) read() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.reads
}

func calSnapshot(title, name string) string {
	return fmt.Sprintf(`{"schema":1,"revision":%q,"viewer":{"can_manage":false,"can_create":["dungeon"]},"away":[],
		"covers_from":"2026-11-01","covers_to":"2027-01-25","more":false,
		"events":[{"id":%q,"version":3,"kind":"dungeon","title":%q,"notes":"","starts_at":1795651200,"ends_at":1795658400,
		"signup_closes_at":1795651200,"day":"2026-11-24","local_date":"2026-11-24","local_time":"18:00","time_zone":"America/Chicago","status":"published","held":false,"capacity":5,
		"mine_organizer":false,"can_edit":false,"can_cancel":false,"mine":null,
		"options":[{"id":"tank","label":"Tank","capacity":1,"allowed":true,"confirmed_count":1,"waiting_count":0,"confirmed":[%q],"waiting":[],
		"confirmed_rows":[{"name":%q,"seq":1,"class":"","seat":""}],"waiting_rows":[]}]}]}`, calRevision, calEvent, title, name, name)
}

const applied = `{"outcome":"applied","reason":"","message":"You are in the group as Tank.","event_id":"abcdef0123456789","result":"confirmed"}`

// scriptCalendar answers the order routes that a pass needs, and the calendar routes from the script.
func scriptCalendar(t *testing.T, s *orderServer) *calendarScript {
	t.Helper()
	script := &calendarScript{
		snapshot: func() (int, string) { return http.StatusOK, calSnapshot("Deadmines", "Ana") },
		action:   func(string, int) (int, string, bool) { return http.StatusOK, applied, true },
	}
	count := 0
	s.edit(func(s *orderServer) {
		s.reply = func(method, path string, body []byte, _ int) (int, string, bool) {
			switch {
			case method == http.MethodGet && path == "/api/addon/calendar":
				script.mu.Lock()
				defer script.mu.Unlock()
				script.reads++
				status, payload := script.snapshot()
				return status, payload, true
			case method == http.MethodPost && path == "/api/addon/calendar/action":
				script.mu.Lock()
				defer script.mu.Unlock()
				script.bodies = append(script.bodies, string(body))
				count++
				return script.action(string(body), count-1)
			case path == "/api/addon/orders/owner":
				return http.StatusOK, `{"owned":true}`, true
			}
			return http.StatusOK, `{"orders":[]}`, true
		}
	})
	return script
}

func signupCommand(id string) string {
	return fmt.Sprintf(`{["id"]=%q,["op"]="signup",["event_id"]=%q,["option"]="tank"}`, id, calEvent)
}

func withdrawCommand(id string) string {
	return fmt.Sprintf(`{["id"]=%q,["op"]="withdraw",["event_id"]=%q}`, id, calEvent)
}

// calendarSave is a save with an empty work order outbox and one calendar outbox.
func calendarSave(install, orderBinding, calendarBinding string, commands ...string) string {
	return fmt.Sprintf(`TigerQuartermasterDB={["install_id"]=%q,["orders"]={["v"]=1,["opt_in"]=true,["binding_id"]=%q,["queue"]={}},["calendar"]={["v"]=1,["binding_id"]=%q,["queue"]={%s}}}`,
		install, orderBinding, calendarBinding, strings.Join(commands, ","))
}

func calendarPC(t *testing.T, commands ...string) (*Installer, []string, *calendarScript, *watcher, time.Time) {
	t.Helper()
	i, clients, script, w, now, _ := calendarServer(t, commands...)
	return i, clients, script, w, now
}

func calendarServer(t *testing.T, commands ...string) (*Installer, []string, *calendarScript, *watcher, time.Time, *orderServer) {
	t.Helper()
	s := startOrderServer(t)
	script := scriptCalendar(t, s)
	i, clients := orderPC(t, s)
	seedBinding(t, i, calInstall, "owner")
	writeTestFile(t, savedFile(clients[0], "owner"), calendarSave(calInstall, testBinding, testBinding, commands...))
	return i, clients, script, setupWatcher(), time.Unix(1795651210, 0), s
}

func calendarFile(client string) string {
	return filepath.Join(wow.AddonDir(client), calendarDataFile)
}

func readCalendarFile(t *testing.T, client string) string {
	t.Helper()
	data, err := os.ReadFile(calendarFile(client))
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func calendarState(t *testing.T, i *Installer) config.CalendarState {
	t.Helper()
	state, err := i.Store.LoadCalendarState()
	if err != nil {
		t.Fatal(err)
	}
	return state
}

func calendarReceipt(t *testing.T, i *Installer, id string) calendar.Receipt {
	t.Helper()
	receipt, ok := calendarState(t, i).Receipts[calendar.Key(calInstall, id)]
	if !ok {
		t.Fatalf("no calendar receipt for %s", id)
	}
	return receipt
}

func TestCalendarSendsABoundCommandOnceAndHandsTheReceiptToTheGame(t *testing.T) {
	i, clients, script, w, now := calendarPC(t, signupCommand(calSignup))
	step(t, i, w, now)
	if len(script.sent()) != 0 {
		t.Fatal("an unstable save was sent")
	}
	if script.read() != 1 || !strings.Contains(readCalendarFile(t, clients[0]), calRevision) {
		t.Fatalf("the first full pass must write the snapshot: %d reads", script.read())
	}
	step(t, i, w, now.Add(sampleEvery))
	if got := script.sent(); len(got) != 1 || got[0] != `{"command_id":"`+calSignup+`","event_id":"`+calEvent+`","op":"signup","option":"tank"}` {
		t.Fatalf("the command body: %v", got)
	}
	receipt := calendarReceipt(t, i, calSignup)
	if receipt.Outcome != calendar.Applied || receipt.Result != "confirmed" || receipt.Attempts != 1 || receipt.EventID != calEvent {
		t.Fatalf("receipt %+v", receipt)
	}
	file := readCalendarFile(t, clients[0])
	for _, want := range []string{`["command_id"] = "` + calSignup + `"`, `["outcome"] = "applied"`, `["result"] = "confirmed"`, `["op"] = "signup"`, `["subject"] = "` + calEvent + `"`} {
		if !strings.Contains(file, want) {
			t.Errorf("the file lacks %s:\n%s", want, file)
		}
	}
	if script.read() != 2 {
		t.Fatalf("a settled command refreshes the snapshot: %d reads", script.read())
	}

	// Nothing is sent again, also after a restart, and an unchanged file is not written again.
	before, _ := os.Stat(calendarFile(clients[0]))
	step(t, i, w, now.Add(2*sampleEvery))
	w = setupWatcher()
	step(t, i, w, now.Add(3*sampleEvery))
	step(t, i, w, now.Add(4*sampleEvery))
	step(t, i, w, now.Add(20*time.Minute))
	if len(script.sent()) != 1 {
		t.Fatalf("a settled command was sent again: %v", script.sent())
	}
	after, _ := os.Stat(calendarFile(clients[0]))
	if !after.ModTime().Equal(before.ModTime()) {
		t.Fatal("a file with the same revision and receipts was written again")
	}
}

func TestCalendarSendsNothingFromASaveThatIsNotTheBoundAccountAndStillWritesTheSnapshot(t *testing.T) {
	// The calendar table names another binding: the commands of an old link are never sent.
	i, clients, script, w, now := calendarPC(t)
	writeTestFile(t, savedFile(clients[0], "owner"), calendarSave(calInstall, testBinding, "ffffffffffffffffffffffffffffffff", signupCommand(calSignup)))
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	if len(script.sent()) != 0 {
		t.Fatalf("a command of another binding was sent: %v", script.sent())
	}
	if script.read() == 0 || !strings.Contains(readCalendarFile(t, clients[0]), calRevision) {
		t.Fatal("the snapshot is for every member: it is written without a binding")
	}

	// A save of another account with the same commands, and a PC with no binding at all, send nothing either.
	writeTestFile(t, savedFile(clients[0], "other"), calendarSave("valid-install-other", testBinding, testBinding, signupCommand("cmd-other-0001")))
	writeTestFile(t, savedFile(clients[0], "owner"), calendarSave(calInstall, testBinding, testBinding, signupCommand(calSignup)))
	step(t, i, w, now.Add(2*sampleEvery))
	step(t, i, w, now.Add(3*sampleEvery))
	for _, body := range script.sent() {
		if strings.Contains(body, "cmd-other-0001") {
			t.Fatalf("an account that is not bound was sent: %s", body)
		}
	}
}

func TestCalendarSendsNothingWithoutABindingOrWithAStaleKey(t *testing.T) {
	i, clients, script, w, now := calendarPC(t, signupCommand(calSignup))
	if err := i.Store.DeleteOrdersState(); err != nil {
		t.Fatal(err)
	}
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	if len(script.sent()) != 0 {
		t.Fatalf("a PC with no binding sent a command: %v", script.sent())
	}
	if !strings.Contains(readCalendarFile(t, clients[0]), calRevision) {
		t.Fatal("the snapshot is written without a binding")
	}
}

func TestCalendarKeepsALostReplyOpenAndRetriesTheSameBytesWithItsOwnBackoff(t *testing.T) {
	i, _, script, w, now := calendarPC(t, signupCommand(calSignup), withdrawCommand(calWithdraw))
	script.action = func(body string, _ int) (int, string, bool) {
		if strings.Contains(body, calSignup) && len(script.bodies) == 1 {
			return 0, "", false
		}
		return http.StatusOK, applied, true
	}
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	open := calendarReceipt(t, i, calSignup)
	if open.Outcome != "" || open.Attempts != 1 || open.Failures != 1 || open.RetryAt.IsZero() {
		t.Fatalf("the lost reply must leave one open attempt with a retry time: %+v", open)
	}
	if len(script.sent()) != 1 {
		t.Fatalf("a failed command stops the sends of that pass: %v", script.sent())
	}
	// The next pass skips the row that waits and sends the next row. The row that waits is not held up by it.
	step(t, i, w, now.Add(2*sampleEvery))
	if got := script.sent(); len(got) != 2 || !strings.Contains(got[1], calWithdraw) {
		t.Fatalf("the other row must go on: %v", got)
	}
	if calendarReceipt(t, i, calWithdraw).Outcome != calendar.Applied {
		t.Fatal("the other row is settled")
	}
	// After its retry time the first row is sent again with the same bytes, and the first result of the server settles it.
	step(t, i, w, open.RetryAt.Add(time.Second))
	got := script.sent()
	if len(got) != 3 || got[2] != got[0] {
		t.Fatalf("a retry must send the same bytes: %v", got)
	}
	settled := calendarReceipt(t, i, calSignup)
	if settled.Outcome != calendar.Applied || settled.Attempts != 2 || settled.Failures != 0 || !settled.RetryAt.IsZero() {
		t.Fatalf("settled receipt %+v", settled)
	}
}

func TestCalendarKeepsTheReasonOfARefusalAndNeverSendsItAgain(t *testing.T) {
	i, clients, script, w, now := calendarPC(t, signupCommand(calSignup), withdrawCommand(calWithdraw))
	script.action = func(body string, _ int) (int, string, bool) {
		if strings.Contains(body, calSignup) {
			return http.StatusOK, `{"outcome":"refused","reason":"conflict","message":"Signups are closed.","event_id":"abcdef0123456789","result":""}`, true
		}
		return http.StatusBadRequest, `{"error":"bad_request"}`, true
	}
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	refused := calendarReceipt(t, i, calSignup)
	if refused.Outcome != calendar.Refused || refused.Reason != "conflict" || refused.Message != "Signups are closed." {
		t.Fatalf("refusal %+v", refused)
	}
	if bad := calendarReceipt(t, i, calWithdraw); bad.Outcome != calendar.Refused || bad.Reason != "bad_request" {
		t.Fatalf("a body that the server refuses is refused for good: %+v", bad)
	}
	if file := readCalendarFile(t, clients[0]); !strings.Contains(file, `["message"] = "Signups are closed."`) {
		t.Fatalf("the reason reaches the game:\n%s", file)
	}
	step(t, i, w, now.Add(time.Hour))
	if len(script.sent()) != 2 {
		t.Fatalf("a refused command was sent again: %v", script.sent())
	}
}

func TestCalendarBacksOffOnARateLimitAnOldBackendAndAServerError(t *testing.T) {
	for name, status := range map[string]int{"forbidden": http.StatusForbidden, "rate": http.StatusTooManyRequests, "old backend": http.StatusNotFound, "server": http.StatusServiceUnavailable} {
		t.Run(name, func(t *testing.T) {
			i, _, script, w, now := calendarPC(t, signupCommand(calSignup))
			script.action = func(string, int) (int, string, bool) { return status, `{"error":"x"}`, true }
			step(t, i, w, now)
			step(t, i, w, now.Add(sampleEvery))
			open := calendarReceipt(t, i, calSignup)
			if open.Outcome != "" || open.Failures != 1 || !open.RetryAt.After(now.Add(sampleEvery)) {
				t.Fatalf("the command must stay open with a retry time: %+v", open)
			}
			if status == http.StatusNotFound && open.RetryAt.Sub(now.Add(sampleEvery)) < 59*time.Minute {
				t.Fatalf("an old backend waits an hour: %v", open.RetryAt.Sub(now))
			}
			if status == http.StatusTooManyRequests && open.RetryAt.Sub(now.Add(sampleEvery)) < 41*time.Second {
				t.Fatalf("a rate limit keeps its Retry-After: %v", open.RetryAt.Sub(now))
			}
			step(t, i, w, now.Add(2*sampleEvery))
			if len(script.sent()) != 1 {
				t.Fatalf("the command was sent before its retry time: %v", script.sent())
			}
		})
	}
}

func TestCalendarNeverSendsACommandThatIsNotValidOrThatChangedUnderItsID(t *testing.T) {
	i, clients, script, w, now := calendarPC(t,
		`{["id"]="cmd-bad-0001",["op"]="cancel",["event_id"]="NOT-AN-EVENT",["version"]=1}`, signupCommand(calSignup))
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	if bad := calendarReceipt(t, i, "cmd-bad-0001"); bad.Outcome != calendar.Refused || bad.Reason != "invalid_event_id" {
		t.Fatalf("a command with a problem is refused: %+v", bad)
	}
	if len(script.sent()) != 1 {
		t.Fatalf("only the valid command is sent: %v", script.sent())
	}
	// An older copy of the save queues another command under a settled id.
	writeTestFile(t, savedFile(clients[0], "owner"), calendarSave(calInstall, testBinding, testBinding, withdrawCommand(calSignup)))
	step(t, i, w, now.Add(2*sampleEvery))
	step(t, i, w, now.Add(3*sampleEvery))
	if len(script.sent()) != 1 {
		t.Fatalf("the changed command was sent: %v", script.sent())
	}
	if changed := calendarReceipt(t, i, calSignup); changed.Outcome != calendar.Refused || changed.Reason != "command_changed" || changed.Op != "withdraw" {
		t.Fatalf("the new content is refused and never shown as the old outcome: %+v", changed)
	}
}

func TestCalendarBoundsTheSendsOfOnePassAndTheAttemptsOfALostCommand(t *testing.T) {
	i, _, script, w, now := calendarPC(t, signupCommand("cmd-one-00001"), signupCommand("cmd-two-00001"), signupCommand("cmd-three-0001"))
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	if len(script.sent()) != maxCalendarSends {
		t.Fatalf("a pass sends at most %d commands: %v", maxCalendarSends, script.sent())
	}
	step(t, i, w, now.Add(2*sampleEvery))
	if len(script.sent()) != 3 {
		t.Fatalf("the next pass sends the rest: %v", script.sent())
	}
}

func TestCalendarEndsACommandThatStayedOpenPastTheHorizonAndOneThatLeftTheSave(t *testing.T) {
	i, _, script, w, now := calendarPC(t, signupCommand(calSignup), withdrawCommand(calWithdraw))
	script.action = func(string, int) (int, string, bool) {
		return http.StatusServiceUnavailable, `{"error":"retryable"}`, true
	}
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	late := now.Add(calendar.RetryHorizon + time.Hour)
	step(t, i, w, late)
	if expired := calendarReceipt(t, i, calSignup); expired.Outcome != calendar.Unconfirmed || expired.Reason != "retry_expired" {
		t.Fatalf("a command that stayed open for the horizon is never sent again: %+v", expired)
	}
	if len(script.sent()) != 2 {
		t.Fatalf("the expired command was sent again: %v", script.sent())
	}
	// A command that no save lists any more cannot be proved.
	j, clients2, script2, w2, now2 := calendarPC(t, signupCommand(calSignup))
	script2.action = func(string, int) (int, string, bool) {
		return http.StatusServiceUnavailable, `{"error":"retryable"}`, true
	}
	step(t, j, w2, now2)
	step(t, j, w2, now2.Add(sampleEvery))
	writeTestFile(t, savedFile(clients2[0], "owner"), calendarSave(calInstall, testBinding, testBinding))
	step(t, j, w2, now2.Add(2*sampleEvery))
	step(t, j, w2, now2.Add(3*sampleEvery))
	if gone := calendarReceipt(t, j, calSignup); gone.Outcome != calendar.Unconfirmed || gone.Reason != "not_queued" {
		t.Fatalf("withdrawn command: %+v", gone)
	}
}

func TestCalendarKeepsTheOldFileWhenTheSnapshotIsNotValidOrNotThere(t *testing.T) {
	i, clients, script, w, now := calendarPC(t)
	step(t, i, w, now)
	good := readCalendarFile(t, clients[0])
	if !strings.Contains(good, "Deadmines") {
		t.Fatal("no snapshot")
	}
	for name, reply := range map[string]func() (int, string){
		"a single pipe":  func() (int, string) { return http.StatusOK, calSnapshot("Dead|cffff0000mines", "Ana") },
		"a server error": func() (int, string) { return http.StatusServiceUnavailable, `{"error":"retryable"}` },
		"an old backend": func() (int, string) { return http.StatusNotFound, `{"error":"not_found"}` },
	} {
		script.snapshot = reply
		later := w.nextRefresh.Add(time.Minute)
		w.nextRefresh = time.Time{}
		before := script.read()
		step(t, i, w, later)
		if script.read() != before+1 {
			t.Fatalf("%s: the snapshot was not asked for", name)
		}
		if got := readCalendarFile(t, clients[0]); got != good {
			t.Fatalf("%s: the old file must stay:\n%s", name, got)
		}
		if state := calendarState(t, i); state.RetryAt.IsZero() || state.Failures == 0 {
			t.Fatalf("%s: a failed read sets a retry time: %+v", name, state)
		}
		// The retry time holds the next read back.
		w.nextRefresh = time.Time{}
		step(t, i, w, later.Add(sampleEvery))
		if script.read() != before+1 {
			t.Fatalf("%s: the read was repeated inside the retry time", name)
		}
		state := calendarState(t, i)
		state.RetryAt, state.Failures = time.Time{}, 0
		if err := i.Store.SaveCalendarState(state); err != nil {
			t.Fatal(err)
		}
	}
}

func TestCalendarWritesTheSnapshotToEveryClientAndForgetClearsIt(t *testing.T) {
	i, clients, _, w, now := calendarPC(t)
	second := filepath.Join(filepath.Dir(clients[0]), "_second_")
	writeTestFile(t, filepath.Join(wow.AddonDir(second), "TigerQuartermaster.toc"), "## Interface: 16001\n## Version: 0.8.0\n")
	writeTestFile(t, filepath.Join(wow.AddonDir(second), craftDataFile), "-- package placeholder\n")
	step(t, i, w, now)
	for _, client := range []string{clients[0], second} {
		if !strings.Contains(readCalendarFile(t, client), calRevision) {
			t.Fatalf("no snapshot in %s", client)
		}
	}
	saved, err := i.Store.LoadInstaller()
	if err != nil {
		t.Fatal(err)
	}
	if err := i.clearCalendarFiles(saved); err != nil {
		t.Fatal(err)
	}
	if err := i.Store.DeleteCalendarState(); err != nil {
		t.Fatal(err)
	}
	for _, client := range []string{clients[0], second} {
		if got := readCalendarFile(t, client); strings.Contains(got, "Deadmines") || !strings.HasPrefix(got, "--") {
			t.Fatalf("forget must leave comments only: %q", got)
		}
	}
	if state := calendarState(t, i); len(state.Receipts) != 0 || len(state.Snapshot) != 0 {
		t.Fatalf("state after forget: %+v", state)
	}
}

func TestCalendarStateOfAnotherKeyOrBindingIsDropped(t *testing.T) {
	i, _, _, w, now := calendarPC(t, signupCommand(calSignup))
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	state, err := i.calendarStateFor(testKey, testBinding)
	if err != nil || len(state.Receipts) != 1 {
		t.Fatalf("same key and binding keep the receipts: %+v %v", state, err)
	}
	other, err := i.calendarStateFor("other-update-key", testBinding)
	if err != nil || len(other.Receipts) != 0 || len(other.Snapshot) != 0 {
		t.Fatalf("another key starts clean and keeps no snapshot: %+v %v", other, err)
	}
	moved, err := i.calendarStateFor(testKey, "ffffffffffffffffffffffffffffffff")
	if err != nil || len(moved.Receipts) != 0 || moved.BindingID != "ffffffffffffffffffffffffffffffff" {
		t.Fatalf("another binding starts clean: %+v %v", moved, err)
	}
}

// watch runs one watcher pass and ignores its error: a pass that ends on a refused key reports it.
func watch(i *Installer, w *watcher, at time.Time) error {
	_, err := i.watchStep(context.Background(), w, at)
	return err
}

func requireCalendarRevoked(t *testing.T, i *Installer, client string) {
	t.Helper()
	if state := orderState(t, i); !state.Suspended || state.Binding != nil {
		t.Fatalf("the refused key must end the work order binding: suspended %t, binding %+v", state.Suspended, state.Binding)
	}
	if got := readCalendarFile(t, client); strings.Contains(got, "Deadmines") || !strings.HasPrefix(got, "--") {
		t.Fatalf("CalendarData.lua must hold comments only:\n%s", got)
	}
}

func TestCalendarActionRefusedKeySuspendsTheKeyStopsTheCalendarAndClearsTheFile(t *testing.T) {
	i, clients, script, w, now := calendarPC(t, signupCommand(calSignup), withdrawCommand(calWithdraw))
	script.action = func(string, int) (int, string, bool) {
		return http.StatusUnauthorized, `{"error":"unauthorized"}`, true
	}
	step(t, i, w, now)
	if !strings.Contains(readCalendarFile(t, clients[0]), "Deadmines") {
		t.Fatal("the first pass must write the snapshot")
	}
	_ = watch(i, w, now.Add(sampleEvery))
	requireCalendarRevoked(t, i, clients[0])
	if len(script.sent()) != 1 {
		t.Fatalf("a refused key stops the sends of the pass: %v", script.sent())
	}
	reads := script.read()
	for _, later := range []time.Duration{2 * sampleEvery, 10 * sampleEvery, 20 * time.Minute} {
		w.nextRefresh = time.Time{}
		_ = watch(i, w, now.Add(later))
	}
	if len(script.sent()) != 1 || script.read() != reads {
		t.Fatalf("a suspended key sends and reads nothing: %d sends, %d reads", len(script.sent()), script.read()-reads)
	}
	requireCalendarRevoked(t, i, clients[0])
}

func TestCalendarSnapshotRefusedKeySuspendsTheKeyAndClearsTheFile(t *testing.T) {
	i, clients, script, w, now := calendarPC(t, signupCommand(calSignup))
	step(t, i, w, now)
	script.snapshot = func() (int, string) { return http.StatusUnauthorized, `{"error":"unauthorized"}` }
	w.nextRefresh = time.Time{}
	_ = watch(i, w, now.Add(sampleEvery))
	requireCalendarRevoked(t, i, clients[0])
	if state := calendarState(t, i); len(state.Snapshot) != 0 {
		t.Fatalf("the snapshot must go with the key: %d bytes", len(state.Snapshot))
	}
	reads := script.read()
	w.nextRefresh = time.Time{}
	_ = watch(i, w, now.Add(time.Hour))
	if script.read() != reads {
		t.Fatal("a suspended key reads the calendar again")
	}
}

func TestCalendarDoesNotRunOnTheTickWhereTheCraftRouteRefusesTheKey(t *testing.T) {
	i, clients, script, w, now, s := calendarServer(t, signupCommand(calSignup))
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	reads, sends := script.read(), len(script.sent())
	s.edit(func(s *orderServer) { s.craftStatus = http.StatusUnauthorized })
	w.nextRefresh = time.Time{}
	writeTestFile(t, savedFile(clients[0], "owner"), calendarSave(calInstall, testBinding, testBinding, signupCommand(calSignup), withdrawCommand(calWithdraw)))
	_ = watch(i, w, now.Add(2*sampleEvery))
	if script.read() != reads || len(script.sent()) != sends {
		t.Fatalf("the calendar pass ran after the craft route refused the key: %d reads, %d sends", script.read()-reads, len(script.sent())-sends)
	}
	requireCalendarRevoked(t, i, clients[0])
}

func TestCalendarOneCommandWithAnInvalidIDNeverBlocksTheSnapshotOrTheOtherReceipts(t *testing.T) {
	i, clients, script, w, now := calendarPC(t,
		`{["id"]="bad id!",["op"]="signup",["event_id"]="`+calEvent+`",["option"]="tank"}`, signupCommand(calSignup))
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	step(t, i, w, now.Add(2*sampleEvery))
	if got := script.sent(); len(got) != 1 || !strings.Contains(got[0], calSignup) {
		t.Fatalf("only the valid command is sent: %v", got)
	}
	file := readCalendarFile(t, clients[0])
	if !strings.Contains(file, `["command_id"] = "`+calSignup+`"`) || strings.Contains(file, "bad id") {
		t.Fatalf("the valid receipt reaches the game and the bad id does not:\n%s", file)
	}
	for key := range calendarState(t, i).Receipts {
		if strings.Contains(key, "bad id") {
			t.Fatalf("a receipt was stored under an invalid id: %q", key)
		}
	}
}

func TestCalendarSnapshotReadHonorsRetryAfterOfARateLimit(t *testing.T) {
	i, _, script, w, now := calendarPC(t)
	script.snapshot = func() (int, string) { return http.StatusTooManyRequests, `{"error":"rate_limited"}` }
	step(t, i, w, now)
	state := calendarState(t, i)
	if wait := state.RetryAt.Sub(now); wait < 42*time.Second || wait > 2*time.Minute {
		t.Fatalf("the read must wait for Retry-After (42 s): %v", wait)
	}
}

func TestCalendarRetriesForbiddenSnapshot(t *testing.T) {
	i, _, script, w, now := calendarPC(t)
	script.snapshot = func() (int, string) { return http.StatusForbidden, `{"error":"forbidden"}` }
	step(t, i, w, now)
	if !calendarState(t, i).RetryAt.After(now) {
		t.Fatal("the calendar needs a retry after a 403")
	}
}

func TestCalendarSnapshotReadRetriesWhenDueOnAPassThatIsNotFull(t *testing.T) {
	i, clients, script, w, now := calendarPC(t)
	script.snapshot = func() (int, string) { return http.StatusServiceUnavailable, `{"error":"retryable"}` }
	step(t, i, w, now)
	failed := calendarState(t, i)
	if failed.LastError != "calendar_read_failed" {
		t.Fatalf("expected calendar_read_failed, got %q", failed.LastError)
	}
	retryAt := failed.RetryAt
	if retryAt.IsZero() || script.read() != 1 {
		t.Fatalf("the first read must fail and wait: %v, %d reads", retryAt, script.read())
	}
	step(t, i, w, retryAt.Add(-time.Second))
	if script.read() != 1 {
		t.Fatal("the read was repeated before its retry time")
	}
	script.snapshot = func() (int, string) { return http.StatusOK, calSnapshot("Deadmines", "Ana") }
	if !w.nextRefresh.After(retryAt.Add(time.Second)) {
		t.Fatal("the test needs a pass that is not full")
	}
	step(t, i, w, retryAt.Add(time.Second))
	if script.read() != 2 || !strings.Contains(readCalendarFile(t, clients[0]), "Deadmines") {
		t.Fatalf("a read that is due must run on the next pass: %d reads", script.read())
	}
	if !strings.Contains(readCalendarFile(t, clients[0]), calRevision) {
		t.Fatal("retry must write the calendar snapshot")
	}
	if got := calendarState(t, i).LastError; got != "" {
		t.Fatalf("a successful calendar read must clear LastError, got %q", got)
	}
}

func TestCalendarReadBackoffNeverPassesTheNextFullPass(t *testing.T) {
	now := time.Unix(1795651210, 0)
	w := &watcher{nextRefresh: now.Add(14 * time.Minute)}
	failure := &api.Error{Status: http.StatusServiceUnavailable}
	for failures := 1; failures <= 12; failures++ {
		if got := readRetry(w, now, failures, failure); got.After(w.nextRefresh) {
			t.Fatalf("failure %d waits past the next full pass: %v", failures, got.Sub(now))
		}
	}
	if got := readRetry(w, now, 1, &api.Error{Status: http.StatusTooManyRequests, RetryAfter: time.Hour}); got.After(w.nextRefresh) {
		t.Fatalf("a long Retry-After must end at the next full pass: %v", got.Sub(now))
	}
	if got := readRetry(w, now, 1, &api.Error{Status: http.StatusNotFound}); got.Sub(now) != time.Hour {
		t.Fatalf("an old backend waits an hour: %v", got.Sub(now))
	}
}

func TestCalendarAnAutomaticBindingWithAnUnstableSaveReadsTheCalendarOnTheFirstPass(t *testing.T) {
	i, clients, script, w, now := calendarPC(t, signupCommand(calSignup))
	state := orderState(t, i)
	state.Binding.Auto = true
	if err := i.Store.SaveOrdersState(state); err != nil {
		t.Fatal(err)
	}
	step(t, i, w, now)
	if script.read() != 1 || !strings.Contains(readCalendarFile(t, clients[0]), calRevision) {
		t.Fatalf("an unstable save must still write the calendar snapshot on the first pass: %d reads", script.read())
	}
	if len(script.sent()) != 0 {
		t.Fatalf("an unstable save must send no calendar command: %v", script.sent())
	}
	step(t, i, w, now.Add(sampleEvery))
	if script.read() != 1 {
		t.Fatalf("the calendar is read once, not on every pass: %d reads", script.read())
	}
	step(t, i, w, now.Add(2*sampleEvery))
	if script.read() != 1 {
		t.Fatalf("the calendar is read once, not on every pass: %d reads", script.read())
	}
}

func linkedCalendarPC(t *testing.T) (*Installer, []string, *calendarScript, *watcher, time.Time) {
	t.Helper()
	i, clients, script, w, now := calendarPC(t, signupCommand(calSignup))
	state := orderState(t, i)
	state.Binding.Auto = true
	if err := i.Store.SaveOrdersState(state); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, calendarFile(clients[0]), "-- Written by the Tiger Team installer.\n")
	realAccount := filepath.Join(t.TempDir(), "linked-account")
	writeTestFile(t, filepath.Join(realAccount, "SavedVariables", wow.AddonName+".lua"),
		calendarSave(calInstall, testBinding, testBinding, signupCommand(calSignup)))
	linkedAccount := filepath.Join(clients[0], "WTF", "Account", "linked")
	if err := os.Symlink(realAccount, linkedAccount); err != nil {
		t.Skip("symlinks are not available")
	}
	return i, clients, script, w, now
}

func TestCalendarSnapshotWritesWhenAutoBindingHasSymlinkedSave(t *testing.T) {
	i, clients, script, w, now := linkedCalendarPC(t)
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	if script.read() != 1 || !strings.Contains(readCalendarFile(t, clients[0]), calRevision) {
		t.Fatalf("a symlinked save with automatic binding must still write the calendar snapshot: %d reads, file=%q",
			script.read(), readCalendarFile(t, clients[0]))
	}
	if len(script.sent()) != 0 {
		t.Fatalf("a pass with an unverified save must send no calendar command: %v", script.sent())
	}
}

func TestCalendarSnapshotWritesDuringSyncLockedWithSymlinkedAutoBindingSave(t *testing.T) {
	i, clients, script, _, _ := linkedCalendarPC(t)
	if err := i.SyncLocked(context.Background()); err != nil {
		t.Fatalf("SyncLocked: %v", err)
	}
	if script.read() != 1 || !strings.Contains(readCalendarFile(t, clients[0]), calRevision) {
		t.Fatalf("SyncLocked must write the calendar snapshot when auto-bind identity is blocked: %d reads, file=%q",
			script.read(), readCalendarFile(t, clients[0]))
	}
	if len(script.sent()) != 0 {
		t.Fatalf("SyncLocked with an unverified save must send no calendar command: %v", script.sent())
	}
}

func TestCalendarSnapshotWritesWhenOrdersStateIsDamagedAndKeepsReceipts(t *testing.T) {
	i, clients, script, w, now := calendarPC(t, signupCommand(calSignup))
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	if calendarReceipt(t, i, calSignup).Outcome != calendar.Applied {
		t.Fatal("expected settled calendar receipt before corruption")
	}
	writeTestFile(t, calendarFile(clients[0]), "-- Written by the Tiger Team installer.\n")
	if err := os.WriteFile(filepath.Join(i.Store.Dir, "installer-orders.json"), []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	w = setupWatcher()
	if err := watch(i, w, now.Add(20*time.Minute)); err == nil {
		t.Fatal("a damaged orders state file must still report its error")
	}
	if !strings.Contains(readCalendarFile(t, clients[0]), calRevision) {
		t.Fatalf("a damaged orders state must not prevent writing the calendar snapshot: %q", readCalendarFile(t, clients[0]))
	}
	if len(script.sent()) != 1 {
		t.Fatalf("no new calendar command may be sent while orders state is damaged: %v", script.sent())
	}
	if got := calendarReceipt(t, i, calSignup); got.Outcome != calendar.Applied {
		t.Fatalf("a damaged orders state must not drop calendar receipts: %+v", got)
	}
	script.snapshot = func() (int, string) { return http.StatusUnauthorized, `{"error":"unauthorized"}` }
	w = setupWatcher()
	_ = watch(i, w, now.Add(40*time.Minute))
	requireCalendarRevoked(t, i, clients[0])
}

func TestCalendarSyncLockedStopsWhenCraftRejectsKey(t *testing.T) {
	s := startOrderServer(t)
	script := scriptCalendar(t, s)
	i, clients := orderPC(t, s)
	writeTestFile(t, calendarFile(clients[0]), "stale")
	writeTestFile(t, filepath.Join(i.Store.Dir, "installer-orders.json"), "{")
	s.edit(func(s *orderServer) { s.craftStatus = http.StatusUnauthorized })
	_ = i.SyncLocked(context.Background())
	if !i.Store.LoadInstallerState().Suspended || script.read() != 0 || len(script.sent()) != 0 {
		t.Fatalf("expected suspension without calendar requests, got %d reads and %d sends", script.read(), len(script.sent()))
	}
	requireCalendarRevoked(t, i, clients[0])
}

func TestCalendarReadKeepsPendingCommandError(t *testing.T) {
	i, _, script, w, now := calendarPC(t, signupCommand(calSignup))
	script.action = func(string, int) (int, string, bool) { return 0, "", false }
	step(t, i, w, now)
	w.nextRefresh = time.Time{}
	step(t, i, w, now.Add(sampleEvery))
	if script.read() < 2 || len(script.sent()) != 1 || calendarState(t, i).LastError != "calendar_sync_failed" {
		t.Fatalf("got %d reads, %d sends, error %q", script.read(), len(script.sent()), calendarState(t, i).LastError)
	}
}

func TestCalendarSnapshotWhenOrdersSaveFails(t *testing.T) {
	s := startOrderServer(t)
	script := scriptCalendar(t, s)
	i, clients := orderPC(t, s)
	seedBinding(t, i, calInstall, "owner")
	writeTestFile(t, savedFile(clients[0], "owner"), calendarSave(calInstall, testBinding, testBinding, signupCommand(calSignup)))
	w, now := setupWatcher(), time.Unix(1795651210, 0)
	step(t, i, w, now)
	path := filepath.Join(i.Store.Dir, "installer-orders.json")
	var once sync.Once
	s.edit(func(s *orderServer) {
		reply := s.reply
		s.reply = func(method, route string, body []byte, n int) (int, string, bool) {
			if strings.HasPrefix(route, "/api/addon/orders") {
				once.Do(func() {
					if err := os.Remove(path); err != nil {
						t.Error(err)
					}
					if err := os.Mkdir(path, 0700); err != nil {
						t.Error(err)
					}
				})
			}
			return reply(method, route, body, n)
		}
	})
	w.nextRefresh = time.Time{}
	before := script.read()
	if err := watch(i, w, now.Add(20*time.Minute)); err == nil {
		t.Fatal("expected a save error")
	}
	if script.read() != before+1 || len(script.sent()) != 0 {
		t.Fatalf("expected only a snapshot after the save failure, got %d reads and %d sends", script.read()-before, len(script.sent()))
	}
}

func rescheduleCommand(id string, version int, date, clock string) string {
	return fmt.Sprintf(`{["id"]=%q,["op"]="reschedule",["event_id"]=%q,["version"]=%d,["date"]=%q,["time"]=%q}`,
		id, calEvent, version, date, clock)
}

func calMoveSnapshot(rev string, version int, clock string, startsAt, endsAt int64) string {
	return fmt.Sprintf(`{"schema":1,"revision":%q,"viewer":{"can_manage":false,"can_create":["dungeon"]},"away":[],
		"covers_from":"2026-09-01","covers_to":"2026-11-12","more":false,
		"events":[{"id":%q,"version":%d,"kind":"dungeon","title":"Deadmines","notes":"","starts_at":%d,"ends_at":%d,
		"signup_closes_at":%d,"day":"2026-09-19","local_date":"2026-09-19","local_time":%q,"time_zone":"America/Chicago","status":"published","held":false,"capacity":5,
		"mine_organizer":true,"can_edit":true,"can_cancel":true,"mine":null,
		"options":[{"id":"tank","label":"Tank","capacity":1,"allowed":true,"confirmed_count":1,"waiting_count":0,"confirmed":["Ana"],"waiting":[],
		"confirmed_rows":[{"name":"Ana","seq":1,"class":"","seat":""}],"waiting_rows":[]}]}]}`,
		rev, calEvent, version, startsAt, endsAt, startsAt, clock)
}

func checkCalendarInLua(t *testing.T, script string, args ...string) {
	t.Helper()
	var bin string
	for _, name := range []string{"lua", "lua5.1"} {
		if path, err := exec.LookPath(name); err == nil {
			bin = path
			break
		}
	}
	if bin == "" {
		t.Skip("Lua is available in the project Nix shell")
	}
	file := filepath.Join(t.TempDir(), "check.lua")
	if err := os.WriteFile(file, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}
	module := filepath.Join("..", "..", "..", "..", "addon", "TigerQuartermaster", "Calendar.lua")
	if out, err := exec.Command(bin, append([]string{file, module}, args...)...).CombinedOutput(); err != nil {
		t.Fatalf("Lua check failed: %v\n%s", err, out)
	}
}

func TestCalendarRescheduleLostReplyKeepsLaterMove(t *testing.T) {
	const (
		cmdID       = "cmd-first-move"
		wantBody    = `{"command_id":"cmd-first-move","date":"2026-09-19","event_id":"abcdef0123456789","op":"reschedule","time":"20:30","version":3}`
		movedReply  = `{"outcome":"applied","reason":"","message":"The new time is saved.","event_id":"abcdef0123456789","result":"moved"}`
		startV3     = 1789866000
		endV3       = 1789873200
		startMoveB  = 1789871400
		endMoveB    = 1789878600
		baseNowUnix = 1789261200
	)
	snapInitial := calMoveSnapshot(calRevision, 3, "20:00", startV3, endV3)
	snapMoveB := calMoveSnapshot(calRevision2, 5, "21:30", startMoveB, endMoveB)

	cases := []struct {
		name     string
		status   int
		payload  string
		answered bool
	}{
		{name: "dropped connection", status: 0, payload: "", answered: false},
		{name: "retryable 503", status: http.StatusServiceUnavailable, payload: `{"error":"retryable"}`, answered: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			i, clients, script, w, _ := calendarPC(t, rescheduleCommand(cmdID, 3, "2026-09-19", "20:30"))
			now := time.Unix(baseNowUnix, 0)
			currentSnap := snapInitial
			failNextRead := false
			script.snapshot = func() (int, string) {
				if failNextRead {
					failNextRead = false
					return http.StatusServiceUnavailable, `{"error":"retryable"}`
				}
				return http.StatusOK, currentSnap
			}
			script.action = func(_ string, attempt int) (int, string, bool) {
				if attempt == 0 {
					return tc.status, tc.payload, tc.answered
				}
				return http.StatusOK, movedReply, true
			}

			step(t, i, w, now)
			fileInitial := requireSlotsMatchCalendar(t, clients[0])
			seqInitial := readCalendarInt(t, fileInitial, testSeqLine, "seq")
			if len(script.sent()) != 0 {
				t.Fatalf("unstable save must not send move A: %v", script.sent())
			}

			step(t, i, w, now.Add(sampleEvery))
			if got := script.sent(); len(got) != 1 || got[0] != wantBody {
				t.Fatalf("first move A body = %v, want [%s]", got, wantBody)
			}
			open := calendarReceipt(t, i, cmdID)
			if open.Outcome != "" || open.Attempts != 1 || open.Failures != 1 || open.RetryAt.IsZero() {
				t.Fatalf("lost reply must leave an open receipt with backoff: %+v", open)
			}
			if got := calendarState(t, i).LastError; got != "calendar_sync_failed" {
				t.Fatalf("LastError after lost reply = %q, want calendar_sync_failed", got)
			}

			currentSnap = snapMoveB
			w.nextRefresh = time.Time{}
			step(t, i, w, open.RetryAt.Add(-time.Second))
			if len(script.sent()) != 1 {
				t.Fatalf("move A retried before its retry time: %v", script.sent())
			}
			fileB := requireSlotsMatchCalendar(t, clients[0])
			seqB := readCalendarInt(t, fileB, testSeqLine, "seq")
			if seqB <= seqInitial {
				t.Fatalf("snapshot B seq = %d, want > %d", seqB, seqInitial)
			}
			laterMove := []string{calRevision2, `["version"] = 5`, `["local_date"] = "2026-09-19"`, `["local_time"] = "21:30"`, `["starts_at"] = 1789871400`}
			for _, want := range laterMove {
				if !strings.Contains(fileB, want) {
					t.Fatalf("snapshot B file lacks %s:\n%s", want, fileB)
				}
			}
			for _, forbid := range []string{cmdID, `["local_time"] = "20:30"`, `["version"] = 3`, `["version"] = 4`} {
				if strings.Contains(fileB, forbid) {
					t.Fatalf("snapshot B file must not contain %s:\n%s", forbid, fileB)
				}
			}

			// A fresh watcher requires two equal samples before sending again.
			i, w = restartInstaller(i)
			retryAt := open.RetryAt.Add(time.Second)
			step(t, i, w, retryAt)
			if len(script.sent()) != 1 {
				t.Fatalf("move A sent before post-restart save stability: %v", script.sent())
			}

			failNextRead = true
			step(t, i, w, retryAt.Add(sampleEvery))
			got := script.sent()
			if len(got) != 2 || got[1] != got[0] || got[1] != wantBody {
				t.Fatalf("retry must send identical bytes: %v", got)
			}
			settled := calendarReceipt(t, i, cmdID)
			if settled.Outcome != calendar.Applied || settled.Result != "moved" || settled.Op != "reschedule" ||
				settled.Subject != calEvent || settled.EventID != calEvent || settled.Message != "The new time is saved." ||
				settled.Attempts != 2 || settled.Failures != 0 || !settled.RetryAt.IsZero() {
				t.Fatalf("unexpected settled receipt: %+v", settled)
			}
			if afterFailedRead := requireSlotsMatchCalendar(t, clients[0]); afterFailedRead != fileB {
				t.Fatalf("receipt must wait for a snapshot read at or after settlement:\n%s", afterFailedRead)
			}

			refreshAt := calendarState(t, i).RetryAt.Add(time.Second)
			step(t, i, w, refreshAt)
			if len(script.sent()) != 2 {
				t.Fatalf("settled move A sent again during snapshot refresh: %v", script.sent())
			}
			if gotErr := calendarState(t, i).LastError; gotErr != "" {
				t.Fatalf("LastError after settlement and snapshot read = %q, want empty", gotErr)
			}
			fileSettled := requireSlotsMatchCalendar(t, clients[0])
			seqSettled := readCalendarInt(t, fileSettled, testSeqLine, "seq")
			if seqSettled <= seqB {
				t.Fatalf("settled file seq = %d, want > %d when receipts change", seqSettled, seqB)
			}
			for _, want := range append(laterMove,
				`["command_id"] = "`+cmdID+`"`, `["op"] = "reschedule"`, `["subject"] = "`+calEvent+`"`,
				`["outcome"] = "applied"`, `["reason"] = ""`, `["result"] = "moved"`, `["message"] = "The new time is saved."`,
			) {
				if !strings.Contains(fileSettled, want) {
					t.Fatalf("settled file lacks %s:\n%s", want, fileSettled)
				}
			}
			for _, forbid := range []string{`["local_time"] = "20:30"`, `["starts_at"] = 1789867800`, `["version"] = 3`, `["version"] = 4`} {
				if strings.Contains(fileSettled, forbid) {
					t.Fatalf("settled file reverted move B (%s):\n%s", forbid, fileSettled)
				}
			}

			beforeInfo, err := os.Stat(calendarFile(clients[0]))
			if err != nil {
				t.Fatal(err)
			}
			step(t, i, w, refreshAt.Add(sampleEvery))
			i, w = restartInstaller(i)
			step(t, i, w, refreshAt.Add(2*sampleEvery))
			step(t, i, w, refreshAt.Add(3*sampleEvery))
			step(t, i, w, refreshAt.Add(20*time.Minute))
			if len(script.sent()) != 2 {
				t.Fatalf("settled move A was sent again: %v", script.sent())
			}
			if again := requireSlotsMatchCalendar(t, clients[0]); again != fileSettled {
				t.Fatalf("unchanged settled file changed:\n%s", again)
			}
			afterInfo, err := os.Stat(calendarFile(clients[0]))
			if err != nil {
				t.Fatal(err)
			}
			if !afterInfo.ModTime().Equal(beforeInfo.ModTime()) {
				t.Fatal("unchanged settled file was rewritten")
			}

			writeTestFile(t, savedFile(clients[0], "owner"), calendarSave(calInstall, testBinding, testBinding))
			step(t, i, w, refreshAt.Add(20*time.Minute+sampleEvery))
			step(t, i, w, refreshAt.Add(20*time.Minute+2*sampleEvery))
			if len(script.sent()) != 2 {
				t.Fatalf("clearing the queue sent another request: %v", script.sent())
			}
			fileCleared := requireSlotsMatchCalendar(t, clients[0])
			if readCalendarInt(t, fileCleared, testSeqLine, "seq") <= seqSettled {
				t.Fatal("clearing the receipt did not advance seq")
			}
			if strings.Contains(fileCleared, cmdID) || !strings.Contains(fileCleared, `["local_time"] = "21:30"`) || !strings.Contains(fileCleared, `["version"] = 5`) {
				t.Fatalf("cleared file must drop the receipt and keep move B:\n%s", fileCleared)
			}

			t.Run("lua round trip", func(t *testing.T) {
				dir := t.TempDir()
				pathB := filepath.Join(dir, "b.lua")
				pathSettled := filepath.Join(dir, "settled.lua")
				pathCleared := filepath.Join(dir, "cleared.lua")
				writeTestFile(t, pathB, fileB)
				writeTestFile(t, pathSettled, fileSettled)
				writeTestFile(t, pathCleared, fileCleared)

				checkCalendarInLua(t, `
local function read(path)
	_G.TigerQuartermasterCalendar = nil
	dofile(path)
	local raw = _G.TigerQuartermasterCalendar
	assert(type(raw) == "table", "missing calendar table in " .. path)
	return raw
end

local modulePath, pathB, pathSettled, pathCleared, binding = arg[1], arg[2], arg[3], arg[4], arg[5]
local Calendar = assert(dofile(modulePath))
local rawB = read(pathB)
local rawSettled = read(pathSettled)
local rawCleared = read(pathCleared)
local db = {
	install_id = "valid-install-owner",
	orders = {v = 1, opt_in = true, binding_id = binding, queue = {}},
	calendar = {v = 1, binding_id = binding, results = {}, queue = {
		{id = "cmd-first-move", op = "reschedule", event_id = "abcdef0123456789", version = 3, date = "2026-09-19", time = "20:30"},
	}},
}

local function loadLaterMove(raw)
	assert(Calendar.newer(raw))
	assert(Calendar.load(raw))
	local event = assert(Calendar.find("abcdef0123456789"))
	local date, clock = Calendar.clock(event)
	assert(event.version == 5 and date == "2026-09-19" and clock == "21:30" and event.starts_at == 1789871400)
end

loadLaterMove(rawB)
assert(Calendar.apply_receipts(db, 1789261215) == 0)
assert(Calendar.pending_count(db) == 1 and #Calendar.results(db) == 0)

loadLaterMove(rawSettled)
assert(Calendar.apply_receipts(db, 1789261230) == 1)
assert(Calendar.pending_count(db) == 0)
local results = Calendar.results(db)
assert(#results == 1 and results[1].id == "cmd-first-move")
assert(results[1].outcome == "applied" and results[1].result == "moved")
assert(Calendar.result_text(results[1]) == "The new time is saved.")
assert(Calendar.dismiss(db, "cmd-first-move"))

loadLaterMove(rawCleared)
assert(#Calendar.receipts() == 0)
assert(Calendar.apply_receipts(db, 1789261260) == 0 and #Calendar.results(db) == 0)
`, pathB, pathSettled, pathCleared, testBinding)
			})
		})
	}
}

func TestCalendarRescheduleRejectsChangedOpenCommand(t *testing.T) {
	const cmdID = "cmd-first-move"
	i, clients, script, w, now := calendarPC(t, rescheduleCommand(cmdID, 3, "2026-09-19", "20:30"))
	script.action = func(string, int) (int, string, bool) { return 0, "", false }
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	open := calendarReceipt(t, i, cmdID)
	if len(script.sent()) != 1 || open.Outcome != "" {
		t.Fatalf("expected one open attempt, got %d sends and %+v", len(script.sent()), open)
	}
	writeTestFile(t, savedFile(clients[0], "owner"), calendarSave(calInstall, testBinding, testBinding, rescheduleCommand(cmdID, 3, "2026-09-19", "20:45")))
	step(t, i, w, open.RetryAt.Add(time.Second))
	step(t, i, w, open.RetryAt.Add(time.Second+sampleEvery))
	if len(script.sent()) != 1 {
		t.Fatalf("changed open move command must not be sent: %v", script.sent())
	}
	refused := calendarReceipt(t, i, cmdID)
	if refused.Outcome != calendar.Refused || refused.Reason != "command_changed" || refused.Op != "reschedule" {
		t.Fatalf("expected command_changed refusal, got %+v", refused)
	}
}
