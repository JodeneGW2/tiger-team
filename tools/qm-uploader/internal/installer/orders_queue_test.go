package installer

import (
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/orders"
)

const (
	queueInstall = "valid-install-owner"
	queueCreate  = "cmd-create-0001"
	queueClaim   = "cmd-claim-0001"
	// unreadableQueue is the number of queue entries that the installer does
	// not read as a whole. It still reads the install id, the character and
	// the binding of such a save, and then stops at the queue.
	unreadableQueue = 257
)

// queueCommands is the queue of the bound save in the queue tests: a create
// and a claim, in queue order.
var queueCommands = []string{
	createCommand(queueCreate, "request-key-0001", "Flask of the Titans", orderNote),
	actionCommand(queueClaim, "claim", orderID),
}

// fillerCommands is n claim commands with different ids. They fill the queue
// of a save above the number of entries that the installer reads.
func fillerCommands(n int) []string {
	commands := make([]string, n)
	for i := range commands {
		commands[i] = actionCommand(fmt.Sprintf("cmd-fill-%04d", i+1), "claim", orderID)
	}
	return commands
}

// seedReceiptHistory puts settled receipts in the private state, as earlier
// passes wrote them. The receipt of keep is the oldest. Newer receipts of
// count commands that no save lists follow it. The installer keeps a bounded
// number of receipts and drops the oldest first. So only a save that still
// lists the command of keep can keep its receipt.
func seedReceiptHistory(t *testing.T, i *Installer, keep string, count int, now time.Time) {
	t.Helper()
	state := orderState(t, i)
	state.Receipts[orders.Key(queueInstall, keep)] = orders.Receipt{
		Op: "create", Outcome: orders.Applied, At: now.Add(-time.Duration(count+2) * time.Minute),
	}
	for n := range count {
		state.Receipts[orders.Key(queueInstall, fmt.Sprintf("cmd-old-%04d", n+1))] = orders.Receipt{
			Op: "claim", Outcome: orders.Applied, At: now.Add(-time.Duration(count+1-n) * time.Minute),
		}
	}
	if err := i.Store.SaveOrdersState(state); err != nil {
		t.Fatal(err)
	}
}

// scriptQueuePass scripts the order server for the queue tests. It says that
// the member owns the character, and it answers each work order write. It
// loses the reply of a claim while lost is set.
func scriptQueuePass(t *testing.T, p *inboxPass, lost *atomic.Bool) {
	t.Helper()
	crafter := memberID
	claimed := fmt.Sprintf(`{"order":%s}`, mustJSON(t, testOrder(orderID, "claimed", otherMember, &crafter)))
	created := fmt.Sprintf(`{"order":%s,"created":true}`, mustJSON(t, testOrder(createdOrderID, "open", memberID, nil)))
	p.s.edit(func(s *orderServer) {
		s.reply = func(method, path string, _ []byte, _ int) (int, string, bool) {
			switch {
			case path == "/api/addon/orders/owner":
				return http.StatusOK, `{"owned":true}`, true
			case method == http.MethodPost && path == "/api/addon/orders/claim" && lost.Load():
				return 0, "", false
			case method == http.MethodPost && path == "/api/addon/orders/claim":
				return http.StatusOK, claimed, true
			case method == http.MethodPost && path == "/api/addon/orders":
				return http.StatusOK, created, true
			}
			return http.StatusOK, `{"orders":[]}`, true
		}
	})
}

// requireOpenClaim checks the pass that lost the reply of the claim. Only the
// claim reached the server, and its attempt stays open.
func requireOpenClaim(t *testing.T, p *inboxPass) {
	t.Helper()
	if got := p.s.writes(); len(got) != 1 || got[0] != "POST /api/addon/orders/claim" {
		t.Fatalf("the pass must send the claim and not the settled create: %v", got)
	}
	if open := receipt(t, p.i, queueInstall, queueClaim); open.Outcome != "" || open.Attempts != 1 {
		t.Fatalf("the lost reply must leave one open attempt: %+v", open)
	}
}

// requireQueueHeld checks the state while the queue of the bound save cannot
// be read as a whole. Nothing was sent. The open attempt stays open, the
// receipt of the settled command that the save still lists stays, and the
// state still lists the commands of the save.
func requireQueueHeld(t *testing.T, p *inboxPass) {
	t.Helper()
	if got := p.s.writes(); len(got) != 1 {
		t.Fatalf("a command was sent while the queue could not be read: %v", got)
	}
	state := orderState(t, p.i)
	if open := state.Receipts[orders.Key(queueInstall, queueClaim)]; open.Outcome != "" || open.Attempts != 1 {
		t.Fatalf("the pass settled or repeated the open attempt: %+v", open)
	}
	if kept := state.Receipts[orders.Key(queueInstall, queueCreate)]; kept.Outcome != orders.Applied {
		t.Fatalf("the pass dropped the receipt of the settled command that the save still lists: %+v", kept)
	}
	path := savedFile(p.clients[0], "owner")
	if ids := state.Queued[path]; !slices.Equal(ids, []string{queueCreate, queueClaim}) || state.Installs[path] != queueInstall {
		t.Fatalf("the pass forgot the commands of the save: %v, install %q", ids, state.Installs[path])
	}
	if state.LastError != "orders_outbox_invalid" {
		t.Fatalf("the pass named the reason %q", state.LastError)
	}
	requireInboxEmpty(t, p.inbox("owner"), "while the queue cannot be read")
}

// requireQueueResumed checks the pass after the queue can be read again. The
// open attempt went on once, the settled create was not sent again, and the
// reason of the pass cleared.
func requireQueueResumed(t *testing.T, p *inboxPass) {
	t.Helper()
	if got := p.s.writes(); len(got) != 2 || got[1] != "POST /api/addon/orders/claim" {
		t.Fatalf("after the queue could be read again: %v", got)
	}
	if done := receipt(t, p.i, queueInstall, queueClaim); done.Outcome != orders.Applied || done.Attempts != 2 {
		t.Fatalf("the open attempt did not go on once: %+v", done)
	}
	if state := orderState(t, p.i); state.LastError != "" || !state.RetryAt.IsZero() || state.Failures != 0 {
		t.Fatalf("the reason of the pass did not clear: %q, retry at %v, failures %d",
			state.LastError, state.RetryAt, state.Failures)
	}
	if fields := inboxFields(t, p.inbox("owner")); fields["payload"] == "" {
		t.Fatalf("the bound account got no inbox back: %v", fields)
	}
}

// A queue that the installer cannot read as a whole is not an empty queue.
// The pass sends nothing of that save and keeps the commands of its last read.
// So an open attempt stays open, the receipt of a settled command that the
// save still lists is not dropped, and the binding stays. When the queue can
// be read again, the open attempt goes on once, and the reason of the pass
// clears.
func TestOrdersKeepTheQueueOfAManualBindingWhileASaveCannotBeReadAsAWhole(t *testing.T) {
	p := newInboxPass(t)
	seedReceiptHistory(t, p.i, queueCreate, 300, p.now)
	var lost atomic.Bool
	lost.Store(true)
	scriptQueuePass(t, p, &lost)
	save := savedFile(p.clients[0], "owner")
	writeTestFile(t, save, orderSave(queueInstall, p.binding, true, queueCommands...))
	for range 4 {
		p.step()
	}
	requireOpenClaim(t, p)

	// A scalar queue must preserve both the open attempt and the settled receipt.
	invalid := strings.Replace(orderSave(queueInstall, p.binding, true), `["queue"]={}`, `["queue"]=false`, 1)
	writeTestFile(t, save, invalid)
	lost.Store(false)
	for range 5 {
		p.step()
	}
	requireQueueHeld(t, p)
	if binding := bindingOf(t, p.i); binding.BindingID != p.binding || binding.Auto {
		t.Fatalf("the pass changed the manual binding: %+v", binding)
	}

	// The queue can be read again.
	writeTestFile(t, save, orderSave(queueInstall, p.binding, true, queueCommands...))
	for range 3 {
		p.step()
	}
	requireQueueResumed(t, p)
}

// The same queue, under an automatic binding. The install id and the character
// of the save come before its queue, so the binding must not end while the
// queue cannot be read. A full pass asks the server about the character again.
func TestOrdersKeepAnAutomaticBindingWhileItsQueueCannotBeReadAsAWhole(t *testing.T) {
	p := newAutoPass(t, "Alder")
	p.save("owner", queueInstall, "Alder")
	p.settle()
	binding := *bindingOf(t, p.i)
	seedReceiptHistory(t, p.i, queueCreate, 300, p.now)
	var lost atomic.Bool
	lost.Store(true)
	scriptQueuePass(t, p.inboxPass, &lost)
	save := savedFile(p.clients[0], "owner")
	paired := func(commands ...string) string {
		return identitySave(queueInstall, "Alder", identityBase-3600, binding.BindingID, true, commands...)
	}
	writeTestFile(t, save, paired(queueCommands...))
	p.later(20 * time.Minute)
	requireOpenClaim(t, p.inboxPass)

	// The queue grows above the number of entries that the installer reads.
	writeTestFile(t, save, paired(slices.Concat(queueCommands, fillerCommands(unreadableQueue-len(queueCommands)))...))
	lost.Store(false)
	for range 5 {
		p.step()
	}
	p.later(20 * time.Minute)
	requireQueueHeld(t, p.inboxPass)
	if held := bindingOf(t, p.i); *held != binding {
		t.Fatalf("the pass changed the automatic binding: %+v, was %+v", held, binding)
	}

	// The queue can be read again.
	writeTestFile(t, save, paired(queueCommands...))
	p.later(time.Minute)
	requireQueueResumed(t, p.inboxPass)
}
