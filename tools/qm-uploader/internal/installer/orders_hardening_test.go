package installer

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/orders"
)

const (
	otherOrderID = "wo_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	install      = "valid-install-owner"
)

func settledOrder(t *testing.T, commands ...string) (*orderServer, *Installer, string, *watcher, time.Time) {
	t.Helper()
	s := startOrderServer(t)
	i, clients, _ := bindPC(t, s)
	seedBinding(t, i, install, "owner")
	path := savedFile(clients[0], "owner")
	writeTestFile(t, path, orderSave(install, testBinding, true, commands...))
	now := time.Unix(1795651210, 0)
	w := setupWatcher()
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	return s, i, path, w, now
}

// A save that was restored from an older copy can list an id that the first
// timeline already settled, with other content. The result of the old command
// must never become the result of the new one.
func TestARestoredSaveThatReusesASettledIDIsRefusedNotAcknowledged(t *testing.T) {
	s, i, path, w, now := settledOrder(t, actionCommand("cmd-claim-0001", "claim", orderID))
	if got := receipt(t, i, install, "cmd-claim-0001"); got.Outcome != orders.Applied || got.OrderID != orderID {
		t.Fatalf("the first command was not applied: %+v", got)
	}
	if len(s.writes()) != 1 {
		t.Fatalf("writes %v", s.writes())
	}

	// The restored save counts from zero again: the same id now cancels a
	// different order.
	writeTestFile(t, path, orderSave(install, testBinding, true, actionCommand("cmd-claim-0001", "cancel", otherOrderID)))
	step(t, i, w, now.Add(2*sampleEvery))
	step(t, i, w, now.Add(3*sampleEvery))
	got := receipt(t, i, install, "cmd-claim-0001")
	if got.Outcome != orders.Refused || got.Reason != "command_changed" || got.OrderID != "" {
		t.Fatalf("the restored command took the old result: %+v", got)
	}
	if len(s.writes()) != 1 {
		t.Fatalf("the changed command was sent: %v", s.writes())
	}
	doc := resultsDocument(orderState(t, i), orderState(t, i).Binding)
	if !strings.Contains(doc, "R~cmd-claim-0001~refused~command_changed~~cancel~"+otherOrderID+"\n") {
		t.Fatalf("the document does not carry the refusal: %q", doc)
	}
	before := orderState(t, i).Receipts
	step(t, i, w, now.Add(4*sampleEvery))
	if after := orderState(t, i).Receipts; fmt.Sprint(after) != fmt.Sprint(before) {
		t.Fatalf("the refusal changed on every pass: %v then %v", before, after)
	}
}

// The same save restored with the same content is the same command: it is not
// sent again and keeps its real outcome.
func TestARestoredSaveWithTheSameCommandKeepsItsOutcome(t *testing.T) {
	command := actionCommand("cmd-claim-0001", "claim", orderID)
	s, i, path, w, now := settledOrder(t, command)
	writeTestFile(t, path, orderSave(install, testBinding, true))
	step(t, i, w, now.Add(2*sampleEvery))
	writeTestFile(t, path, orderSave(install, testBinding, true, command))
	step(t, i, w, now.Add(3*sampleEvery))
	step(t, i, w, now.Add(4*sampleEvery))
	if got := receipt(t, i, install, "cmd-claim-0001"); got.Outcome != orders.Applied {
		t.Fatalf("receipt %+v", got)
	}
	if len(s.writes()) != 1 {
		t.Fatalf("the same command was sent again: %v", s.writes())
	}
}

// A target of the wrong type must never reach the server as no target at all.
func TestAMalformedTargetIsRefusedAndNeverSentAsAGuildWideOrder(t *testing.T) {
	entry := `{["id"]="cmd-create-0001",["op"]="create",["request_key"]="request-key-0001",["recipe"]="Flask",["quantity"]=2,["materials"]="have",["target_member_id"]=123456789012345678}`
	s, i, _, w, now := settledOrder(t, entry)
	step(t, i, w, now.Add(2*sampleEvery))
	if len(s.writes()) != 0 {
		t.Fatalf("a command with a damaged target was sent: %v", s.writes())
	}
	if got := receipt(t, i, install, "cmd-create-0001"); got.Outcome != orders.Refused || got.Reason != "invalid_target" {
		t.Fatalf("receipt %+v", got)
	}
}

func TestReleaseIsSentAsAnAction(t *testing.T) {
	s, i, _, _, _ := settledOrder(t, actionCommand("cmd-release-0001", "release", orderID))
	if writes := s.writes(); len(writes) != 1 || writes[0] != "POST /api/addon/orders/release" {
		t.Fatalf("writes %v", writes)
	}
	if got := receipt(t, i, install, "cmd-release-0001"); got.Outcome != orders.Applied || got.OrderID != orderID {
		t.Fatalf("receipt %+v", got)
	}
}

// Every full read gets the next revision of the state, and the revision never
// goes back. The document carries it, so the addon orders by it.
func TestEachSnapshotReadGetsTheNextRevisionAndTheDocumentCarriesIt(t *testing.T) {
	_, i, _, w, now := settledOrder(t)
	first := orderState(t, i)
	if first.Snapshot == nil || first.Snapshot.Revision != 1 || first.SnapshotRevision != 1 {
		t.Fatalf("first snapshot %+v", first.Snapshot)
	}
	// The clock of the PC goes back: the time of the snapshot is older, the
	// revision is newer.
	w.nextRefresh = time.Time{}
	step(t, i, w, now.Add(-time.Hour))
	second := orderState(t, i)
	if !second.Snapshot.RefreshedAt.Before(first.Snapshot.RefreshedAt) {
		t.Fatalf("the test did not move the clock back: %v %v", first.Snapshot.RefreshedAt, second.Snapshot.RefreshedAt)
	}
	if second.Snapshot.Revision <= first.Snapshot.Revision || second.SnapshotRevision != second.Snapshot.Revision {
		t.Fatalf("revisions %d then %d", first.Snapshot.Revision, second.Snapshot.Revision)
	}
	records := wireFields(t, resultsDocument(second, second.Binding))
	if got := records[0][6]; got != fmt.Sprint(second.Snapshot.Revision) {
		t.Fatalf("the header revision is %s: %v", got, records[0])
	}
}

// A full list of available orders must not push the member's own claim out of
// the document.
func TestExportWritesTheMembersOwnActiveOrdersBeforeTheAvailableOnes(t *testing.T) {
	s := startOrderServer(t)
	i, clients, out := bindPC(t, s)
	path := savedFile(clients[0], "owner")
	note := strings.Repeat("a", orders.MaxNote)
	var available []orders.Order
	for n := range 50 {
		order := testOrder(fmt.Sprintf("wo_%032x", n), "open", otherMember, nil)
		order.Note = &note
		available = append(available, order)
	}
	holder := memberID
	claimed := testOrder("wo_fffffffffffffffffffffffffffffff0", "claimed", otherMember, &holder)
	ready := testOrder("wo_fffffffffffffffffffffffffffffff1", "ready", otherMember, &holder)
	asked := testOrder("wo_fffffffffffffffffffffffffffffff2", "open", memberID, nil)
	closed := testOrder("wo_fffffffffffffffffffffffffffffff3", "completed", memberID, nil)
	exportState(t, i, func(state *config.OrdersState) {
		boundState(path)(state)
		state.Snapshot.Available = available
		state.Snapshot.Mine = []orders.Order{claimed, ready}
		state.Snapshot.Requested = []orders.Order{closed, asked}
	})
	if err := i.ExportOrders(); err != nil {
		t.Fatal(err)
	}
	doc := out.String()
	if len(doc) > wireMax {
		t.Fatalf("the document is %d bytes", len(doc))
	}
	records := wireFields(t, doc)
	if records[0][5] != "1" {
		t.Fatalf("the document is not partial: %v", records[0])
	}
	var seen []string
	for _, record := range records[1 : len(records)-1] {
		if record[0] == "O" {
			seen = append(seen, record[1]+" "+record[2])
		}
	}
	for n, want := range []string{
		"mine " + claimed.ID, "mine " + ready.ID, "requested " + asked.ID,
	} {
		if len(seen) <= n || seen[n] != want {
			t.Fatalf("the member's own orders do not come first: %v", seen)
		}
	}
	if !strings.Contains(strings.Join(seen, "\n"), "available wo_") {
		t.Fatalf("no available order was written: %v", seen)
	}
	for _, line := range seen {
		if line == "requested "+closed.ID {
			t.Fatalf("a closed order came before the available ones: %v", seen)
		}
	}
}

// The server keeps the first outcome of a command for a limited time, so the
// installer stops sending a command whose outcome it never learned. After the
// horizon the command is unconfirmed and is never sent again.
func TestOrdersStopRetryingACommandAfterTheHorizon(t *testing.T) {
	s := startOrderServer(t)
	i, clients := orderPC(t, s)
	seedBinding(t, i, "valid-install-owner", "owner")
	writeTestFile(t, savedFile(clients[0], "owner"), orderSave("valid-install-owner", testBinding, true,
		actionCommand("cmd-claim-0001", "claim", orderID)))
	s.edit(loseWriteReplies)
	now := time.Unix(1795651210, 0)
	w := setupWatcher()
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	first := receipt(t, i, "valid-install-owner", "cmd-claim-0001")
	if first.Outcome != "" || first.Attempts != 1 || first.FirstAt.IsZero() {
		t.Fatalf("a lost reply must stay open with its first attempt: %+v", first)
	}

	// Inside the horizon the command is sent again.
	inside := now.Add(orders.RetryHorizon - time.Hour)
	step(t, i, w, inside)
	step(t, i, w, inside.Add(sampleEvery))
	if got := receipt(t, i, "valid-install-owner", "cmd-claim-0001"); got.Attempts < 2 || got.Outcome != "" || !got.FirstAt.Equal(first.FirstAt) {
		t.Fatalf("a retry inside the horizon: %+v", got)
	}
	sent := len(s.writes())

	// Past it, the command is unconfirmed and nothing is sent.
	past := now.Add(orders.RetryHorizon + time.Hour)
	for n := range 3 {
		step(t, i, w, past.Add(time.Duration(n)*sampleEvery))
	}
	got := receipt(t, i, "valid-install-owner", "cmd-claim-0001")
	if got.Outcome != orders.Unconfirmed || got.Reason != "retry_expired" {
		t.Fatalf("the command past the horizon: %+v", got)
	}
	if len(s.writes()) != sent {
		t.Fatalf("a command past the horizon was sent: %v", s.writes())
	}
	if doc := resultsDocument(orderState(t, i), orderState(t, i).Binding); !strings.Contains(doc, "R~cmd-claim-0001~unconfirmed~retry_expired~~claim~"+orderID+"\n") {
		t.Fatalf("the document does not carry the end of the retries: %q", doc)
	}
}

// A receipt of an older installer has no first attempt time. One saved attempt
// gives it; with more attempts it is unknown, so the command is not sent again.
func TestOrdersRetryHorizonOfALegacyReceipt(t *testing.T) {
	for _, attempts := range []int{1, 2} {
		s := startOrderServer(t)
		i, clients := orderPC(t, s)
		seedBinding(t, i, "valid-install-owner", "owner")
		writeTestFile(t, savedFile(clients[0], "owner"), orderSave("valid-install-owner", testBinding, true,
			actionCommand("cmd-claim-0001", "claim", orderID)))
		s.edit(loseWriteReplies)
		now := time.Unix(1795651210, 0)
		w := setupWatcher()
		step(t, i, w, now)
		step(t, i, w, now.Add(sampleEvery))
		state := orderState(t, i)
		for key, r := range state.Receipts {
			r.FirstAt, r.Attempts = time.Time{}, attempts
			state.Receipts[key] = r
		}
		if err := i.Store.SaveOrdersState(state); err != nil {
			t.Fatal(err)
		}
		sent := len(s.writes())
		later := now.Add(16 * 24 * time.Hour)
		if attempts == 2 {
			later = now.Add(time.Hour)
		}
		for n := range 3 {
			step(t, i, w, later.Add(time.Duration(n)*sampleEvery))
		}
		got := receipt(t, i, "valid-install-owner", "cmd-claim-0001")
		if got.Outcome != orders.Unconfirmed || got.Reason != "retry_expired" || len(s.writes()) != sent {
			t.Fatalf("%d legacy attempts: %+v, %d sends after the upgrade", attempts, got, len(s.writes())-sent)
		}
	}
}

// A receipt names the command that it settled: its op and its order or request
// key. When a save lists the same id for another command, the receipt that the
// installer writes is the refusal of the command that the save lists now.
func TestOrdersReceiptsNameTheCommandThatTheySettled(t *testing.T) {
	s := startOrderServer(t)
	i, clients := orderPC(t, s)
	seedBinding(t, i, "valid-install-owner", "owner")
	writeTestFile(t, savedFile(clients[0], "owner"), orderSave("valid-install-owner", testBinding, true,
		createCommand("cmd-create-0001", "rq-create-0001", "Flask", "note"),
		actionCommand("cmd-cancel-0001", "cancel", orderID),
		`{["id"]="cmd-bad-0001",["op"]="trade",["order_id"]="wo_12"}`))
	now := time.Unix(1795651210, 0)
	w := setupWatcher()
	step(t, i, w, now)
	for n := 1; n <= 4; n++ {
		step(t, i, w, now.Add(time.Duration(n)*sampleEvery))
	}
	for id, want := range map[string][2]string{
		"cmd-create-0001": {"create", "rq-create-0001"},
		"cmd-cancel-0001": {"cancel", orderID},
		"cmd-bad-0001":    {"", ""},
	} {
		got := receipt(t, i, "valid-install-owner", id)
		subject := got.Subject
		if want[0] == "create" {
			// A create subject is the request key and the content hash.
			subject, _, _ = strings.Cut(subject, ":")
		}
		if got.Op != want[0] || subject != want[1] {
			t.Fatalf("%s names %q and %q, want %v", id, got.Op, got.Subject, want)
		}
	}
	doc := resultsDocument(orderState(t, i), orderState(t, i).Binding)
	for _, line := range []string{
		"R~cmd-create-0001~applied~~" + createdOrderID + "~create~" + receipt(t, i, "valid-install-owner", "cmd-create-0001").Subject + "\n",
		"R~cmd-cancel-0001~applied~~" + orderID + "~cancel~" + orderID + "\n",
		"R~cmd-bad-0001~refused~unknown_command~~~\n",
	} {
		if !strings.Contains(doc, line) {
			t.Fatalf("the document lacks %q:\n%s", line, doc)
		}
	}
}
