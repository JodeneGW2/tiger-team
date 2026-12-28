package installer

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/orders"
)

// pairingText is the one line that bind prints.
var pairingText = regexp.MustCompile(`^QMWO1~B~([A-Za-z0-9_-]{16,128})~([a-f0-9]{32})\n$`)

// bindPC is an installer that samples a save without waiting five seconds and
// that keeps what it prints.
func bindPC(t *testing.T, s *orderServer) (*Installer, []string, *bytes.Buffer) {
	t.Helper()
	i, clients := orderPC(t, s)
	i.SampleWait = time.Millisecond
	out := &bytes.Buffer{}
	i.Out = out
	return i, clients, out
}

// allRequests is every work order request. The calendar snapshot is for every member, so it is not one of them.
func allRequests(s *orderServer) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.DeleteFunc(slices.Clone(s.requests), func(request string) bool { return strings.Contains(request, "/api/addon/calendar") })
}

func bindingOf(t *testing.T, i *Installer) *config.Binding {
	t.Helper()
	binding := orderState(t, i).Binding
	if binding == nil {
		t.Fatal("the private state has no binding")
	}
	return binding
}

func TestBindOrdersPrintsOnlyThePairingLine(t *testing.T) {
	s := startOrderServer(t)
	i, clients, out := bindPC(t, s)
	path := savedFile(clients[0], "owner")
	writeTestFile(t, path, orderSave("valid-install-owner", "", false))
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}

	if err := i.BindOrders(context.Background(), "valid-install-owner"); err != nil {
		t.Fatal(err)
	}
	text := out.String()
	fields := pairingText.FindStringSubmatch(text)
	if fields == nil {
		t.Fatalf("pairing text %q", text)
	}
	if fields[1] != "valid-install-owner" {
		t.Fatalf("pairing install ID %q", fields[1])
	}
	binding := bindingOf(t, i)
	if binding.InstallID != "valid-install-owner" || binding.AccountID != "owner" ||
		binding.KeyID != keyID(testKey) || binding.BindingID != fields[2] {
		t.Fatalf("saved binding %+v", binding)
	}
	if len(allRequests(s)) != 0 {
		t.Fatalf("bind made a request: %v", allRequests(s))
	}
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(before, after) {
		t.Fatal("bind wrote into the game folder")
	}
	info, err := os.Stat(filepath.Join(i.Store.Dir, "installer-orders.json"))
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("the private state has mode %v", info.Mode().Perm())
	}
}

func TestBindOrdersKeepsThePairingOfTheSameAccountAndKey(t *testing.T) {
	s := startOrderServer(t)
	i, clients, out := bindPC(t, s)
	writeTestFile(t, savedFile(clients[0], "owner"), orderSave("valid-install-owner", "", false))
	ctx := context.Background()
	if err := i.BindOrders(ctx, "valid-install-owner"); err != nil {
		t.Fatal(err)
	}
	first := out.String()
	out.Reset()
	if err := i.BindOrders(ctx, "valid-install-owner"); err != nil {
		t.Fatal(err)
	}
	if out.String() != first {
		t.Fatalf("a repeat changed the pairing: %q and %q", first, out.String())
	}
	if got := bindingOf(t, i).BindingID; "QMWO1~B~valid-install-owner~"+got+"\n" != first {
		t.Fatalf("the epoch rotated on a repeat: %q", got)
	}
}

func TestBindOrdersRefusesAnInstallIDThatIsNotInOneStableSave(t *testing.T) {
	s := startOrderServer(t)
	i, clients, out := bindPC(t, s)
	writeTestFile(t, savedFile(clients[0], "one"), orderSave("valid-install-one", "", false))
	writeTestFile(t, savedFile(clients[0], "two"), orderSave("valid-install-one", "", false))
	writeTestFile(t, savedFile(clients[0], "three"), orderSave("valid-install-three", "", false))
	ctx := context.Background()
	for _, c := range []struct{ id, want string }{
		{"short", "is not a valid install ID"},
		{"valid-install-missing", "no stable account save"},
		{"valid-install-one", "2 account saves hold the install ID"},
	} {
		out.Reset()
		err := i.BindOrders(ctx, c.id)
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Fatalf("%s: error %v, want %q", c.id, err, c.want)
		}
		if out.Len() != 0 {
			t.Fatalf("%s: a refused bind printed %q", c.id, out.String())
		}
	}
	if state := orderState(t, i); state.Binding != nil {
		t.Fatalf("a refused bind saved a binding: %+v", state.Binding)
	}
}

func TestBindOrdersWaitsForTheInstallerLock(t *testing.T) {
	s := startOrderServer(t)
	i, clients, out := bindPC(t, s)
	writeTestFile(t, savedFile(clients[0], "owner"), orderSave("valid-install-owner", "", false))
	release, err := i.Lock(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if err := i.BindOrders(ctx, "valid-install-owner"); err == nil {
		t.Fatal("bind ran without the installer lock")
	}
	if out.Len() != 0 {
		t.Fatalf("bind printed %q without the lock", out.String())
	}
}

func TestBindOrdersStartsANewEpochForAnotherAccountOrKey(t *testing.T) {
	s := startOrderServer(t)
	i, clients, out := bindPC(t, s)
	one, two := savedFile(clients[0], "one"), savedFile(clients[0], "two")
	writeTestFile(t, one, orderSave("valid-install-one", "", false))
	writeTestFile(t, two, orderSave("valid-install-two", "", false))
	ctx := context.Background()
	if err := i.BindOrders(ctx, "valid-install-one"); err != nil {
		t.Fatal(err)
	}
	first := bindingOf(t, i).BindingID

	// The member bound one account and queued a command that was never sent.
	state := orderState(t, i)
	path := one
	state.Installs[path] = "valid-install-one"
	state.Queued[path] = []string{"cmd-create-0009"}
	state.Snapshot = &orders.Snapshot{
		Version: orders.Version, RefreshedAt: time.Unix(1795651200, 0),
		Available: []orders.Order{testOrder(orderID, "open", memberID, nil)},
		Mine:      []orders.Order{}, Requested: []orders.Order{},
	}
	if err := i.Store.SaveOrdersState(state); err != nil {
		t.Fatal(err)
	}

	out.Reset()
	if err := i.BindOrders(ctx, "valid-install-two"); err != nil {
		t.Fatal(err)
	}
	second := bindingOf(t, i)
	if second.BindingID == first || second.InstallID != "valid-install-two" || second.AccountID != "two" {
		t.Fatalf("the binding of another account did not start a new epoch: %+v", second)
	}
	if out.String() != "QMWO1~B~valid-install-two~"+second.BindingID+"\n" {
		t.Fatalf("pairing text %q", out.String())
	}
	state = orderState(t, i)
	if state.Snapshot != nil {
		t.Fatal("a new binding kept the snapshot of the old one")
	}
	settled := state.Receipts[orders.Key("valid-install-one", "cmd-create-0009")]
	if settled.Outcome != orders.Unconfirmed || settled.Reason != "binding_changed" {
		t.Fatalf("the queued command of the old binding: %+v", settled)
	}
	if len(state.Installs) != 0 || len(state.Queued) != 0 {
		t.Fatalf("a new binding kept the queues of the old one: %+v %+v", state.Installs, state.Queued)
	}

	// A repeat of the new account keeps the new epoch.
	out.Reset()
	if err := i.BindOrders(ctx, "valid-install-two"); err != nil {
		t.Fatal(err)
	}
	if out.String() != "QMWO1~B~valid-install-two~"+second.BindingID+"\n" {
		t.Fatalf("a repeat changed the pairing: %q", out.String())
	}

	// Another member key needs its own binding.
	saveKey(t, i.Store, "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", i.WoWPath)
	out.Reset()
	if err := i.BindOrders(ctx, "valid-install-two"); err != nil {
		t.Fatal(err)
	}
	third := bindingOf(t, i)
	if third.BindingID == second.BindingID || third.KeyID != keyID("eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee") {
		t.Fatalf("the binding of another key did not start a new epoch: %+v", third)
	}
}

func TestOrdersSendNothingOfAnOldBinding(t *testing.T) {
	s := startOrderServer(t)
	i, clients, out := bindPC(t, s)
	one, two := savedFile(clients[0], "one"), savedFile(clients[0], "two")
	writeTestFile(t, one, orderSave("valid-install-one", "", false))
	writeTestFile(t, two, orderSave("valid-install-two", "", false))
	ctx := context.Background()
	if err := i.BindOrders(ctx, "valid-install-one"); err != nil {
		t.Fatal(err)
	}
	first := bindingOf(t, i).BindingID

	// The addon imports the pairing text and queues a command under it.
	writeTestFile(t, one, orderSave("valid-install-one", first, true,
		createCommand("cmd-create-0001", "request-key-0001", "Flask of the Titans", orderNote)))
	now := time.Unix(1795651210, 0)
	w := setupWatcher()
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	if len(s.writes()) != 1 {
		t.Fatalf("the bound account did not send its command: %v", s.writes())
	}

	// The member binds the other account. The first save keeps the old epoch
	// and queues one more command under it.
	out.Reset()
	if err := i.BindOrders(ctx, "valid-install-two"); err != nil {
		t.Fatal(err)
	}
	second := bindingOf(t, i).BindingID
	if second == first {
		t.Fatal("the epoch did not change")
	}
	writeTestFile(t, one, orderSave("valid-install-one", first, true,
		createCommand("cmd-create-0001", "request-key-0001", "Flask of the Titans", orderNote),
		createCommand("cmd-create-0002", "request-key-0002", "Flask of the Titans", orderNote)))
	w = setupWatcher()
	for n := range 4 {
		step(t, i, w, now.Add(time.Duration(n+2)*20*time.Minute))
	}
	if len(s.writes()) != 1 {
		t.Fatalf("a command of the old binding was sent: %v", s.writes())
	}
	state := orderState(t, i)
	if _, sent := state.Receipts[orders.Key("valid-install-one", "cmd-create-0002")]; sent {
		t.Fatal("a command of the old binding left a receipt")
	}
	if len(state.Installs) != 0 || len(state.Queued) != 0 {
		t.Fatalf("the old binding stayed queued: %+v %+v", state.Installs, state.Queued)
	}

	// The new account sends under the new epoch.
	writeTestFile(t, two, orderSave("valid-install-two", second, true,
		createCommand("cmd-create-0003", "request-key-0003", "Flask of the Titans", orderNote)))
	w = setupWatcher()
	for n := range 4 {
		step(t, i, w, now.Add(time.Duration(n+6)*20*time.Minute))
	}
	if len(s.writes()) != 2 {
		t.Fatalf("the new binding did not send: %v", s.writes())
	}
	if body := s.body(1); !strings.Contains(body, `"request_key":"request-key-0003"`) {
		t.Fatalf("the second write went to the wrong account: %s", body)
	}
	if got := receipt(t, i, "valid-install-two", "cmd-create-0003"); got.Outcome != orders.Applied {
		t.Fatalf("receipt %+v", got)
	}
}

func TestOrdersSendNothingWithoutABinding(t *testing.T) {
	s := startOrderServer(t)
	i, clients := orderPC(t, s)
	writeTestFile(t, savedFile(clients[0], "owner"), orderSave("valid-install-owner", testBinding, true,
		createCommand("cmd-create-0001", "request-key-0001", "Flask of the Titans", orderNote)))
	now := time.Unix(1795651210, 0)
	w := setupWatcher()
	for n := range 4 {
		step(t, i, w, now.Add(time.Duration(n)*20*time.Minute))
	}
	if len(allRequests(s)) != 0 {
		t.Fatalf("an unbound member made a request: %v", allRequests(s))
	}
	if state := orderState(t, i); len(state.Receipts) != 0 || len(state.Queued) != 0 {
		t.Fatalf("an unbound member queued work: %+v %+v", state.Receipts, state.Queued)
	}
}

// exportState saves the private state that one export prints.
func exportState(t *testing.T, i *Installer, edit func(*config.OrdersState)) {
	t.Helper()
	state := orderState(t, i)
	edit(&state)
	if err := i.Store.SaveOrdersState(state); err != nil {
		t.Fatal(err)
	}
}

// wireFields splits a results document into its records and their columns.
func wireFields(t *testing.T, doc string) [][]string {
	t.Helper()
	if !strings.HasSuffix(doc, "END\n") {
		t.Fatalf("the document does not end with an END line: %q", doc)
	}
	lines := strings.Split(strings.TrimSuffix(doc, "\n"), "\n")
	fields := make([][]string, len(lines))
	for n, line := range lines {
		fields[n] = strings.Split(line, "~")
	}
	return fields
}

// checkWireText proves that a document is printable ASCII with only the tab and
// the newline as control bytes, and that it is valid UTF-8.
func checkWireText(t *testing.T, doc string) {
	t.Helper()
	if !utf8.ValidString(doc) {
		t.Fatal("the document is not valid UTF-8")
	}
	for _, r := range doc {
		if r == '\n' {
			continue
		}
		if r < 0x20 || r > 0x7e {
			t.Fatalf("the document holds the byte %q", r)
		}
	}
}

func boundState(path string) func(*config.OrdersState) {
	crafter := memberID
	return func(state *config.OrdersState) {
		state.Binding = &config.Binding{
			InstallID: "valid-install-owner", AccountID: "owner",
			KeyID: keyID(testKey), BindingID: testBinding,
		}
		state.Installs = map[string]string{path: "valid-install-owner"}
		state.Queued = map[string][]string{path: {"cmd-create-0001", "cmd-claim-0001", "cmd-open-0001"}}
		state.Receipts = map[string]orders.Receipt{
			orders.Key("valid-install-owner", "cmd-create-0001"): {
				Op: "create", Subject: "rq-golden-0001", Outcome: orders.Applied, OrderID: createdOrderID,
				At: time.Unix(1795651200, 0),
			},
			orders.Key("valid-install-owner", "cmd-claim-0001"): {
				Op: "claim", Subject: orderID, Outcome: orders.Refused, Reason: "already_claimed",
				At: time.Unix(1795651201, 0),
			},
			orders.Key("valid-install-owner", "cmd-open-0001"): {
				Op: "claim", Attempts: 1, At: time.Unix(1795651202, 0),
			},
			orders.Key("valid-install-two", "cmd-create-0001"): {
				Op: "create", Outcome: orders.Applied, OrderID: orderID,
				At: time.Unix(1795651203, 0),
			},
		}
		state.Snapshot = &orders.Snapshot{
			Version: orders.Version, RefreshedAt: time.Unix(1795651200, 0),
			MaxAgeSeconds: int(orderSnapshotAge / time.Second),
			Available:     []orders.Order{testOrder(orderID, "open", memberID, nil)},
			Mine:          []orders.Order{testOrder(createdOrderID, "claimed", otherMember, &crafter)},
			Requested:     []orders.Order{},
		}
	}
}

func TestExportOrdersWritesTheContractDocument(t *testing.T) {
	s := startOrderServer(t)
	i, clients, out := bindPC(t, s)
	exportState(t, i, boundState(savedFile(clients[0], "owner")))
	before := configFiles(t, i)

	if err := i.ExportOrders(); err != nil {
		t.Fatal(err)
	}
	doc := out.String()
	checkWireText(t, doc)
	if len(doc) > wireMax {
		t.Fatalf("the document is %d bytes", len(doc))
	}
	records := wireFields(t, doc)
	if len(records) != 6 {
		t.Fatalf("the document has %d records: %q", len(records), doc)
	}
	header := records[0]
	if len(header) != 7 || header[0] != "QMWO1" || header[1] != "S" ||
		header[2] != "valid-install-owner" || header[3] != testBinding ||
		header[4] != "1795651200" || header[5] != "0" || header[6] != "0" {
		t.Fatalf("header %v", header)
	}
	if records[5][0] != "END" || len(records[5]) != 1 {
		t.Fatalf("last record %v", records[5])
	}
	// The terminal receipts of the still queued commands come first, in command
	// id order. An attempt with no outcome and a receipt of another install
	// are not in the document.
	for n, want := range [][]string{
		{"R", "cmd-claim-0001", "refused", "already_claimed", "", "claim", orderID},
		{"R", "cmd-create-0001", "applied", "", createdOrderID, "create", "rq-golden-0001"},
	} {
		if !slices.Equal(records[n+1], want) {
			t.Fatalf("receipt %d is %v, want %v", n, records[n+1], want)
		}
	}
	// The member's own orders come before the orders that any crafter may take.
	if mine := records[3]; mine[1] != "mine" || mine[2] != createdOrderID || mine[12] != memberID {
		t.Fatalf("the first list is not the member's own: %v", mine)
	}
	order := records[4]
	if len(order) != 20 || order[0] != "O" || order[1] != "available" || order[2] != orderID ||
		order[3] != "open" || order[4] != "alchemy" {
		t.Fatalf("order record %v", order)
	}
	if order[5] != "3132333435" || order[6] != hexOf("Flask of the Titans") {
		t.Fatalf("recipe columns %v", order[5:7])
	}
	if order[7] != "" || order[10] != memberID || order[11] != "" || order[12] != "" {
		t.Fatalf("member columns %v", order)
	}
	if order[8] != "2" || order[9] != "have" || order[13] != hexOf(orderNote) || order[14] != "1795651200" {
		t.Fatalf("order columns %v", order)
	}
	// The document holds no key, no key hash and no plain text of a free field.
	for _, secret := range []string{testKey, keyID(testKey), orderNote, "Flask of the Titans"} {
		if strings.Contains(doc, secret) {
			t.Fatalf("the document holds %q", secret)
		}
	}
	if len(allRequests(s)) != 0 {
		t.Fatalf("the export made a request: %v", allRequests(s))
	}
	if after := configFiles(t, i); after != before {
		t.Fatalf("the export wrote state: %q and %q", before, after)
	}
}

func hexOf(text string) string { return fmt.Sprintf("%x", []byte(text)) }

// configFiles is the name and the content of every file of the config folder.
func configFiles(t *testing.T, i *Installer) string {
	t.Helper()
	entries, err := os.ReadDir(i.Store.Dir)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, entry := range entries {
		data, err := os.ReadFile(filepath.Join(i.Store.Dir, entry.Name()))
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, entry.Name()+"="+string(data))
	}
	return strings.Join(out, "\n")
}

func TestExportOrdersStaysWithinTheLimit(t *testing.T) {
	s := startOrderServer(t)
	i, clients, out := bindPC(t, s)
	path := savedFile(clients[0], "owner")
	note := strings.Repeat("a", orders.MaxNote)
	var many []orders.Order
	for n := range 400 {
		order := testOrder(fmt.Sprintf("wo_%032x", n), "open", memberID, nil)
		order.Note = &note
		many = append(many, order)
	}
	exportState(t, i, func(state *config.OrdersState) {
		boundState(path)(state)
		state.Snapshot.Available = many
	})
	if err := i.ExportOrders(); err != nil {
		t.Fatal(err)
	}
	doc := out.String()
	checkWireText(t, doc)
	if len(doc) > wireMax {
		t.Fatalf("the document is %d bytes", len(doc))
	}
	records := wireFields(t, doc)
	if records[0][5] != "1" {
		t.Fatalf("the header does not report a partial document: %v", records[0])
	}
	if records[len(records)-1][0] != "END" {
		t.Fatalf("the document does not end with an END line: %v", records[len(records)-1])
	}
	rows := 0
	for _, record := range records[1 : len(records)-1] {
		switch {
		case record[0] == "R" && len(record) == 7:
		case record[0] == "O" && len(record) == 20:
			rows++
		default:
			t.Fatalf("a cut record went on the wire: %v", record)
		}
	}
	if rows == 0 || rows == len(many) {
		t.Fatalf("the document holds %d of %d orders", rows, len(many))
	}
}

func TestExportOrdersLeavesOutARecordThatIsNotValidText(t *testing.T) {
	s := startOrderServer(t)
	i, clients, out := bindPC(t, s)
	path := savedFile(clients[0], "owner")
	control := "flask\tfor the raid"
	broken := string([]byte{0x66, 0x6c, 0xff})
	exportState(t, i, func(state *config.OrdersState) {
		boundState(path)(state)
		state.Receipts[orders.Key("valid-install-owner", "cmd-claim-0001")] = orders.Receipt{
			Op: "claim", Outcome: orders.Refused, Reason: "Already Claimed",
		}
		bad := testOrder("wo_11111111111111111111111111111111", "open", memberID, nil)
		bad.Note = &control
		state.Snapshot.Available = append(state.Snapshot.Available, bad)
		state.Snapshot.Mine = []orders.Order{}
	})
	if err := i.ExportOrders(); err != nil {
		t.Fatal(err)
	}
	doc := out.String()
	checkWireText(t, doc)
	records := wireFields(t, doc)
	if records[0][5] != "1" {
		t.Fatalf("the header does not report a partial document: %v", records[0])
	}
	if len(records) != 4 {
		t.Fatalf("the document has %d records: %q", len(records), doc)
	}
	if !slices.Equal(records[1], []string{"R", "cmd-create-0001", "applied", "", createdOrderID, "create", "rq-golden-0001"}) {
		t.Fatalf("the valid receipt is missing: %v", records[1])
	}
	if records[2][2] != orderID {
		t.Fatalf("the valid order is missing: %v", records[2])
	}

	// The private state file cannot hold text that is not UTF-8, so the
	// encoder is checked with the state in memory.
	state := config.NewOrdersState(keyID(testKey))
	boundState(path)(&state)
	worse := testOrder("wo_22222222222222222222222222222222", "open", memberID, nil)
	worse.Note = &broken
	state.Snapshot.Available = append(state.Snapshot.Available, worse)
	state.Snapshot.Mine = []orders.Order{}
	doc = resultsDocument(state, state.Binding)
	checkWireText(t, doc)
	records = wireFields(t, doc)
	if records[0][5] != "1" {
		t.Fatalf("the header does not report a partial document: %v", records[0])
	}
	for _, record := range records[1 : len(records)-1] {
		if record[0] == "O" && record[2] == "wo_22222222222222222222222222222222" {
			t.Fatalf("an order whose note is not UTF-8 went on the wire: %v", record)
		}
	}
}

func TestExportOrdersWritesUTF8TextAsHexadecimal(t *testing.T) {
	s := startOrderServer(t)
	i, clients, out := bindPC(t, s)
	path := savedFile(clients[0], "owner")
	note := "Flask für die Gilde"
	exportState(t, i, func(state *config.OrdersState) {
		boundState(path)(state)
		order := testOrder(orderID, "open", memberID, nil)
		order.Note = &note
		state.Snapshot.Available = []orders.Order{order}
		state.Snapshot.Mine = []orders.Order{}
	})
	if err := i.ExportOrders(); err != nil {
		t.Fatal(err)
	}
	doc := out.String()
	checkWireText(t, doc)
	records := wireFields(t, doc)
	if got := records[3][13]; got != hexOf(note) {
		t.Fatalf("note column %q, want %q", got, hexOf(note))
	}
	decoded, err := strconv.ParseUint(records[0][4], 10, 64)
	if err != nil || decoded != 1795651200 {
		t.Fatalf("refreshed column %q", records[0][4])
	}
}

func TestExportOrdersReportsNoSnapshotAndAnOldOne(t *testing.T) {
	s := startOrderServer(t)
	i, clients, out := bindPC(t, s)
	path := savedFile(clients[0], "owner")
	for _, c := range []struct {
		name    string
		edit    func(*config.OrdersState)
		partial string
	}{
		{"no snapshot", func(state *config.OrdersState) { state.Snapshot = nil }, "0"},
		{"old version", func(state *config.OrdersState) { state.Snapshot.Version = 0 }, "1"},
		{"no refresh time", func(state *config.OrdersState) { state.Snapshot.RefreshedAt = time.Time{} }, "1"},
		{"a list that was not read", func(state *config.OrdersState) { state.Snapshot.Mine = nil }, "1"},
	} {
		exportState(t, i, func(state *config.OrdersState) {
			boundState(path)(state)
			c.edit(state)
		})
		out.Reset()
		if err := i.ExportOrders(); err != nil {
			t.Fatal(err)
		}
		doc := out.String()
		checkWireText(t, doc)
		records := wireFields(t, doc)
		if records[0][4] != "0" || records[0][5] != c.partial {
			t.Fatalf("%s: header %v", c.name, records[0])
		}
		if len(records) != 4 {
			t.Fatalf("%s: the document has %d records: %q", c.name, len(records), doc)
		}
	}
}

func TestExportOrdersNeedsTheBindingOfTheCurrentKey(t *testing.T) {
	s := startOrderServer(t)
	i, clients, out := bindPC(t, s)
	path := savedFile(clients[0], "owner")
	if err := i.ExportOrders(); !errors.Is(err, errNotBound) {
		t.Fatalf("an unbound export returned %v", err)
	}
	exportState(t, i, func(state *config.OrdersState) {
		boundState(path)(state)
		state.Binding.KeyID = keyID("another member key")
	})
	if err := i.ExportOrders(); !errors.Is(err, errNotBound) {
		t.Fatalf("the export of another key returned %v", err)
	}
	exportState(t, i, func(state *config.OrdersState) {
		boundState(path)(state)
		state.Binding.BindingID = "NOT-HEX"
	})
	if err := i.ExportOrders(); err == nil || !strings.Contains(err.Error(), "not valid") {
		t.Fatalf("a damaged binding returned %v", err)
	}
	if out.Len() != 0 {
		t.Fatalf("a refused export printed %q", out.String())
	}
}

// An order row carries the item id and the recipe id as numbers, the names of
// its people, and an empty column for a person it does not have.
func TestExportOrdersCarryTheIdsAndTheNames(t *testing.T) {
	order := testOrder(orderID, "open", memberID, nil)
	requester := "Alder"
	itemID, recipeID := int64(14046), int64(18405)
	order.RequesterName, order.ItemID, order.RecipeID = &requester, &itemID, &recipeID
	row, ok := orderRow(orders.ListAvailable, order)
	if !ok {
		t.Fatal("the order did not go on the wire")
	}
	got := strings.Split(strings.TrimSuffix(row, "\n"), "~")
	if len(got) != 20 {
		t.Fatalf("columns %v", got)
	}
	want := map[int]string{11: "", 12: "", 15: hexOf("Alder"), 16: "", 17: "", 18: "14046", 19: "18405"}
	for column, value := range want {
		if got[column] != value {
			t.Fatalf("column %d is %q, want %q (%v)", column, got[column], value, got)
		}
	}

	order.ItemID, order.RecipeID = nil, nil
	row, _ = orderRow(orders.ListAvailable, order)
	got = strings.Split(strings.TrimSuffix(row, "\n"), "~")
	if got[18] != "" || got[19] != "" {
		t.Fatalf("an order with no ids has empty columns: %v", got)
	}
}
