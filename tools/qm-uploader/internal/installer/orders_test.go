package installer

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/orders"
	"tigerteam.gg/qm-uploader/internal/shortcut"
)

const (
	testBinding = "0123456789abcdef0123456789abcdef"
	memberID    = "123456789012345678"
	otherMember = "987654321098765432"
	orderID     = "wo_0123456789abcdef0123456789abcdef"
	orderNote   = "flask for the sunday raid"
)

// orderServer is a loopback Worker with the work order routes. A test sets
// reply to script one route, or lists to answer a read.
type orderServer struct {
	mu       sync.Mutex
	url      string
	requests []string
	bodies   []string
	counts   map[string]int
	lists    map[string][]orders.Order
	// owned lists the lowercase names that the key's member owns.
	owned map[string]bool
	// reply answers one request: the status, the body, and whether an answer
	// is sent at all. A false third value loses the reply.
	reply func(method, path string, body []byte, count int) (int, string, bool)
	// craftStatus, when set, is the status of every craft sync request.
	craftStatus int
	// combined makes the server answer the combined lists route. By default it answers 404, as a Worker from before the route does.
	combined bool
}

func startOrderServer(t *testing.T) *orderServer {
	t.Helper()
	s := &orderServer{counts: map[string]int{}, lists: map[string][]orders.Order{}}
	mux := http.NewServeMux()
	mux.HandleFunc("/api/addon/raider-latest", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"addon": map[string]string{"version": "0.8.0"}})
	})
	mux.HandleFunc("/api/addon/crafts/sync", func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		status := s.craftStatus
		s.mu.Unlock()
		if status != 0 {
			w.WriteHeader(status)
			_, _ = io.WriteString(w, `{"error":"unauthorized"}`)
			return
		}
		var req api.CraftRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		changed := req.KnownETag != "tag"
		reply := map[string]any{"etag": "tag", "changed": changed, "results": []any{}}
		if changed {
			reply["crafts"] = json.RawMessage(`{"v":1,"complete":true,"dictionary":[],"rows":[]}`)
		}
		_ = json.NewEncoder(w).Encode(reply)
	})
	mux.HandleFunc("/api/addon/orders", s.handle)
	mux.HandleFunc("/api/addon/orders/", s.handle)
	mux.HandleFunc("/api/addon/calendar", s.handle)
	mux.HandleFunc("/api/addon/calendar/", s.handle)
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	s.url = server.URL
	return s
}

func (s *orderServer) handle(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	key := r.Method + " " + r.URL.Path
	s.mu.Lock()
	s.requests = append(s.requests, key)
	s.bodies = append(s.bodies, string(body))
	count := s.counts[key]
	s.counts[key] = count + 1
	script, lists, owned, combined := s.reply, s.lists, s.owned, s.combined
	s.mu.Unlock()
	if r.URL.Path == "/api/addon/orders/lists" {
		// The scripts below answer one list at a time, as a Worker from before the combined route does.
		if !combined {
			http.NotFound(w, r)
			return
		}
		all := func(list string) []orders.Order {
			if lists[list] == nil {
				return []orders.Order{}
			}
			return lists[list]
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"available": all("available"), "mine": all("mine"), "requested": all("requested")})
		return
	}
	if script != nil {
		status, payload, answered := script(r.Method, r.URL.Path, body, count)
		if !answered {
			conn, _, err := w.(http.Hijacker).Hijack()
			if err != nil {
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			_ = conn.Close()
			return
		}
		if status == http.StatusTooManyRequests {
			w.Header().Set("Retry-After", "42")
		}
		w.WriteHeader(status)
		_, _ = io.WriteString(w, payload)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	switch {
	case r.Method == http.MethodPost && r.URL.Path == "/api/addon/orders":
		_ = json.NewEncoder(w).Encode(map[string]any{"order": testOrder(createdOrderID, "open", memberID, nil), "created": true})
	case r.Method == http.MethodPost && r.URL.Path == "/api/addon/orders/owner":
		var ask struct {
			Character string `json:"character"`
		}
		_ = json.Unmarshal(body, &ask)
		if !owned[strings.ToLower(ask.Character)] {
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `{"error":"not_owned"}`)
			return
		}
		_, _ = io.WriteString(w, `{"owned":true}`)
	case r.Method == http.MethodPost:
		var action struct {
			OrderID string `json:"order_id"`
		}
		_ = json.Unmarshal(body, &action)
		state := map[string]string{"claim": "claimed", "ready": "ready", "complete": "completed", "cancel": "cancelled", "release": "open"}
		op := strings.TrimPrefix(r.URL.Path, "/api/addon/orders/")
		holder := memberID
		crafter := &holder
		if op == "release" {
			crafter = nil
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"order": testOrder(action.OrderID, state[op], otherMember, crafter)})
	default:
		list := strings.TrimPrefix(r.URL.Path, "/api/addon/orders/")
		got := lists[list]
		if got == nil {
			got = []orders.Order{}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"orders": got})
	}
}

const createdOrderID = "wo_fedcba9876543210fedcba9876543210"

// edit changes the script of the server.
func (s *orderServer) edit(fn func(*orderServer)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	fn(s)
}

func loseWriteReplies(s *orderServer) {
	s.reply = func(method, _ string, _ []byte, _ int) (int, string, bool) {
		if method == http.MethodPost {
			return 0, "", false
		}
		return http.StatusOK, `{"orders":[]}`, true
	}
}

// writes is every work order write that the server received, in order.
func (s *orderServer) writes() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []string
	for _, request := range s.requests {
		if strings.HasPrefix(request, http.MethodPost+" /api/addon/orders") && request != ownerRequest {
			out = append(out, request)
		}
	}
	return out
}

// ownerRequest is the ownership question of the automatic binding. It changes
// nothing on the server.
const ownerRequest = "POST /api/addon/orders/owner"

// owners is the number of ownership questions that the server received.
func (s *orderServer) owners() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.counts[ownerRequest]
}

// reads is the number of reads of one list.
func (s *orderServer) reads(list string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.counts[http.MethodGet+" /api/addon/orders/"+list]
}

// body returns the body of the nth work order write.
func (s *orderServer) body(n int) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	seen := 0
	for index, request := range s.requests {
		if !strings.HasPrefix(request, http.MethodPost+" /api/addon/orders") || request == ownerRequest {
			continue
		}
		if seen == n {
			return s.bodies[index]
		}
		seen++
	}
	return ""
}

func testOrder(id, state, requester string, crafter *string) orders.Order {
	at := time.Unix(1795651200, 0).UTC().Format(time.RFC3339)
	note := orderNote
	return orders.Order{
		ID: id, State: state, RequesterID: requester, CrafterID: crafter,
		Profession: "alchemy", RecipeKey: "12345", RecipeName: "Flask of the Titans",
		Quantity: 2, Materials: "have", Note: &note,
		CreatedAt: at, UpdatedAt: at, ExpiresAt: at,
	}
}

func orderPC(t *testing.T, s *orderServer) (*Installer, []string) {
	t.Helper()
	root := realTempDir(t)
	clients := []string{addClient(t, root)}
	store := &config.Store{Dir: filepath.Join(t.TempDir(), "config")}
	saveKey(t, store, testKey, root)
	return &Installer{
		Store: store, WoWPath: root, Out: io.Discard,
		NewClient: func(token string) (*api.Client, error) { return api.New(s.url, token, "test") },
		Shortcut:  shortcut.Target{GOOS: "linux", Home: t.TempDir(), Getenv: func(string) string { return "" }},
	}, clients
}

// orderSave is a saved file with one work order outbox.
func orderSave(install, binding string, optIn bool, commands ...string) string {
	return fmt.Sprintf(`TigerQuartermasterDB={["install_id"]=%q,["orders"]={["v"]=1,["opt_in"]=%t,["binding_id"]=%q,["queue"]={%s}}}`,
		install, optIn, binding, strings.Join(commands, ","))
}

// seedBinding saves the binding of one install in the private state, as the
// bind command leaves it.
func seedBinding(t *testing.T, i *Installer, install, account string) {
	t.Helper()
	state := orderState(t, i)
	state.Binding = &config.Binding{
		InstallID: install, AccountID: account, KeyID: keyID(testKey), BindingID: testBinding,
	}
	if err := i.Store.SaveOrdersState(state); err != nil {
		t.Fatal(err)
	}
}

func createCommand(id, key, recipe, note string) string {
	return fmt.Sprintf(`{["id"]=%q,["op"]="create",["request_key"]=%q,["recipe"]=%q,["quantity"]=2,["materials"]="have",["note"]=%q}`,
		id, key, recipe, note)
}

func actionCommand(id, op, id2 string) string {
	return fmt.Sprintf(`{["id"]=%q,["op"]=%q,["order_id"]=%q}`, id, op, id2)
}

func orderState(t *testing.T, i *Installer) config.OrdersState {
	t.Helper()
	state, err := i.Store.LoadOrdersState()
	if err != nil {
		t.Fatal(err)
	}
	return state
}

func receipt(t *testing.T, i *Installer, install, id string) orders.Receipt {
	t.Helper()
	state := orderState(t, i)
	receipt, ok := state.Receipts[orders.Key(install, id)]
	if !ok {
		t.Fatalf("no receipt for %s", id)
	}
	return receipt
}

func TestOrdersSendQueuedCommandsOnceAcrossRestarts(t *testing.T) {
	s := startOrderServer(t)
	i, clients := orderPC(t, s)
	seedBinding(t, i, "valid-install-owner", "owner")
	writeTestFile(t, savedFile(clients[0], "owner"), orderSave("valid-install-owner", testBinding, true,
		createCommand("cmd-create-0001", "request-key-0001", "Flask of the Titans", orderNote),
		actionCommand("cmd-claim-0001", "claim", orderID)))
	now := time.Unix(1795651210, 0)
	w := setupWatcher()
	step(t, i, w, now)
	if len(s.writes()) != 0 {
		t.Fatal("an unstable save was sent")
	}
	step(t, i, w, now.Add(sampleEvery))
	if len(s.writes()) != 2 || s.writes()[0] != "POST /api/addon/orders" || s.writes()[1] != "POST /api/addon/orders/claim" {
		t.Fatalf("queued commands were not sent in order: %v", s.writes())
	}
	if body := s.body(0); !strings.Contains(body, `"request_key":"request-key-0001"`) ||
		!strings.Contains(body, `"quantity":2`) || !strings.Contains(body, `"materials":"have"`) {
		t.Fatalf("create body %s", body)
	}
	if body := s.body(1); body != `{"order_id":"`+orderID+`","command_id":"cmd-claim-0001"}` {
		t.Fatalf("action body %s", body)
	}
	created := receipt(t, i, "valid-install-owner", "cmd-create-0001")
	claimed := receipt(t, i, "valid-install-owner", "cmd-claim-0001")
	if created.Outcome != orders.Applied || created.OrderID != createdOrderID || created.Attempts != 1 {
		t.Fatalf("create receipt %+v", created)
	}
	if claimed.Outcome != orders.Applied || claimed.OrderID != orderID {
		t.Fatalf("claim receipt %+v", claimed)
	}

	step(t, i, w, now.Add(2*sampleEvery))
	step(t, i, w, now.Add(20*time.Minute))
	w = setupWatcher()
	step(t, i, w, now.Add(20*time.Minute+sampleEvery))
	step(t, i, w, now.Add(40*time.Minute))
	if len(s.writes()) != 2 {
		t.Fatalf("a settled command was sent again: %v", s.writes())
	}
	if s.reads("available") < 3 || s.reads("available") != s.reads("mine") || s.reads("mine") != s.reads("requested") {
		t.Fatalf("every full pass must read the three lists: %d %d %d", s.reads("available"), s.reads("mine"), s.reads("requested"))
	}
}

func TestOrdersSendNothingWithoutTheOptInMarker(t *testing.T) {
	s := startOrderServer(t)
	i, clients := orderPC(t, s)
	seedBinding(t, i, "valid-install-one", "one")
	writeTestFile(t, savedFile(clients[0], "one"), orderSave("valid-install-one", testBinding, false,
		createCommand("cmd-create-0001", "request-key-0001", "Flask of the Titans", orderNote)))
	writeTestFile(t, savedFile(clients[0], "two"), `TigerQuartermasterDB={["install_id"]="valid-install-two",["crafts"]={["v"]=1}}`)
	now := time.Unix(1795651210, 0)
	w := setupWatcher()
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	step(t, i, w, now.Add(2*sampleEvery))
	if len(s.writes()) != 0 {
		t.Fatalf("a save without the marker started a request: %v", s.writes())
	}
	if state := orderState(t, i); len(state.Receipts) != 0 {
		t.Fatalf("a save without the marker left receipts: %+v", state.Receipts)
	}
}

func TestOrdersRefuseTerminalOutcomesAndNeverResendThem(t *testing.T) {
	for _, reason := range []string{"already_claimed", "wrong_state", "stale", "not_the_crafter", "unknown_order"} {
		t.Run(reason, func(t *testing.T) {
			s := startOrderServer(t)
			status := map[string]int{"already_claimed": 409, "wrong_state": 409, "stale": 409, "not_the_crafter": 403, "unknown_order": 404}[reason]
			s.edit(func(s *orderServer) {
				s.reply = func(method, path string, _ []byte, _ int) (int, string, bool) {
					if method == http.MethodPost {
						return status, `{"error":"` + reason + `"}`, true
					}
					return 200, `{"orders":[]}`, true
				}
			})
			i, clients := orderPC(t, s)
			seedBinding(t, i, "valid-install-owner", "owner")
			writeTestFile(t, savedFile(clients[0], "owner"), orderSave("valid-install-owner", testBinding, true,
				actionCommand("cmd-claim-0001", "claim", orderID)))
			now := time.Unix(1795651210, 0)
			w := setupWatcher()
			step(t, i, w, now)
			step(t, i, w, now.Add(sampleEvery))
			got := receipt(t, i, "valid-install-owner", "cmd-claim-0001")
			if got.Outcome != orders.Refused || got.Reason != reason || got.Attempts != 1 {
				t.Fatalf("a first refusal must stay a refusal: %+v", got)
			}
			if s.reads("mine") != 1 {
				t.Fatal("a first refusal read the member's orders")
			}
			step(t, i, w, now.Add(2*sampleEvery))
			step(t, i, w, now.Add(20*time.Minute))
			if len(s.writes()) != 1 {
				t.Fatalf("a refused command was sent again: %v", s.writes())
			}
		})
	}
}

func TestOrdersRefuseAQueuedCommandThatIsNotValid(t *testing.T) {
	s := startOrderServer(t)
	i, clients := orderPC(t, s)
	seedBinding(t, i, "valid-install-owner", "owner")
	writeTestFile(t, savedFile(clients[0], "owner"), orderSave("valid-install-owner", testBinding, true,
		`{["id"]="cmd-create-0001",["op"]="create",["request_key"]="request-key-0001",["recipe"]="Flask",["quantity"]=99,["materials"]="have"}`))
	now := time.Unix(1795651210, 0)
	w := setupWatcher()
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	if len(s.writes()) != 0 {
		t.Fatalf("an invalid command was sent: %v", s.writes())
	}
	if got := receipt(t, i, "valid-install-owner", "cmd-create-0001"); got.Outcome != orders.Refused || got.Reason != "invalid_quantity" {
		t.Fatalf("receipt %+v", got)
	}
}

// A lost reply is answered by the server, not guessed from a list: the server
// records the result of an action under the command id, so the retry gets the
// first result back. The installer makes no read of the member's orders to
// settle a command, and a refusal of the retry is a real refusal.
func TestOrdersRetryOfALostActionReadsTheServerResultAndNoList(t *testing.T) {
	for _, refused := range []bool{false, true} {
		t.Run(fmt.Sprintf("refused=%t", refused), func(t *testing.T) {
			s := startOrderServer(t)
			i, clients := orderPC(t, s)
			seedBinding(t, i, "valid-install-owner", "owner")
			writeTestFile(t, savedFile(clients[0], "owner"), orderSave("valid-install-owner", testBinding, true,
				actionCommand("cmd-claim-0001", "claim", orderID)))
			crafter := memberID
			var bodies []string
			s.edit(func(s *orderServer) {
				s.reply = func(method, path string, body []byte, count int) (int, string, bool) {
					if method == http.MethodGet {
						return listReply(t, s, path)
					}
					bodies = append(bodies, string(body))
					if count == 0 {
						return 0, "", false // the write is applied and the reply is lost
					}
					if refused {
						return 409, `{"error":"already_claimed"}`, true
					}
					return 200, `{"order":` + mustJSON(t, testOrder(orderID, "claimed", otherMember, &crafter)) + `}`, true
				}
			})
			now := time.Unix(1795651210, 0)
			w := setupWatcher()
			step(t, i, w, now)
			step(t, i, w, now.Add(sampleEvery))
			if got := receipt(t, i, "valid-install-owner", "cmd-claim-0001"); got.Outcome != "" || got.Attempts != 1 {
				t.Fatalf("a lost reply must stay open: %+v", got)
			}
			retry := orderState(t, i).RetryAt
			w = setupWatcher()
			step(t, i, w, retry.Add(time.Second))
			step(t, i, w, retry.Add(time.Second+sampleEvery))
			got := receipt(t, i, "valid-install-owner", "cmd-claim-0001")
			if len(s.writes()) != 2 || len(bodies) != 2 || bodies[0] != bodies[1] {
				t.Fatalf("the retry changed the request: %v %v", s.writes(), bodies)
			}
			if !strings.Contains(bodies[0], `"command_id":"cmd-claim-0001"`) {
				t.Fatalf("the action carried no command id: %s", bodies[0])
			}
			if !refused && (got.Outcome != orders.Applied || got.OrderID != orderID) {
				t.Fatalf("the replayed success was not applied: %+v", got)
			}
			if refused && (got.Outcome != orders.Refused || got.Reason != "already_claimed" || got.OrderID != orderID) {
				t.Fatalf("a real refusal was not kept: %+v", got)
			}
			if s.reads("mine") != s.reads("available") {
				t.Fatalf("a command was settled by reading the member's list: %d", s.reads("mine"))
			}
			step(t, i, w, retry.Add(time.Second+2*sampleEvery))
			if len(s.writes()) != 2 {
				t.Fatalf("a settled command was sent again: %v", s.writes())
			}
		})
	}
}

func TestOrdersCreateReplaySendsTheSameBody(t *testing.T) {
	s := startOrderServer(t)
	i, clients := orderPC(t, s)
	seedBinding(t, i, "valid-install-owner", "owner")
	writeTestFile(t, savedFile(clients[0], "owner"), orderSave("valid-install-owner", testBinding, true,
		createCommand("cmd-create-0001", "request-key-0001", "Flask of the Titans", orderNote)))
	s.edit(func(s *orderServer) {
		s.reply = func(method, _ string, _ []byte, count int) (int, string, bool) {
			if method == http.MethodPost && count == 0 {
				return 0, "", false
			}
			if method == http.MethodPost {
				return 200, `{"order":` + mustJSON(t, testOrder(createdOrderID, "open", memberID, nil)) + `,"created":false}`, true
			}
			return 200, `{"orders":[]}`, true
		}
	})
	now := time.Unix(1795651210, 0)
	w := setupWatcher()
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	retry := orderState(t, i).RetryAt
	step(t, i, w, retry.Add(time.Second))
	if len(s.writes()) != 2 || s.body(0) != s.body(1) {
		t.Fatalf("the replay changed the request: %q and %q", s.body(0), s.body(1))
	}
	if got := receipt(t, i, "valid-install-owner", "cmd-create-0001"); got.Outcome != orders.Applied || got.OrderID != createdOrderID {
		t.Fatalf("receipt %+v", got)
	}
}

// listReply answers one read from the lists of the server.
func listReply(t *testing.T, s *orderServer, path string) (int, string, bool) {
	t.Helper()
	s.mu.Lock()
	got := s.lists[strings.TrimPrefix(path, "/api/addon/orders/")]
	s.mu.Unlock()
	if got == nil {
		got = []orders.Order{}
	}
	return 200, `{"orders":` + mustJSON(t, got) + `}`, true
}

func mustJSON(t *testing.T, value any) string {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestOrdersKeepTheLastGoodSnapshotThroughAFailedRead(t *testing.T) {
	s := startOrderServer(t)
	i, clients := orderPC(t, s)
	seedBinding(t, i, "valid-install-owner", "owner")
	writeTestFile(t, savedFile(clients[0], "owner"), orderSave("valid-install-owner", testBinding, true))
	crafter := memberID
	s.edit(func(s *orderServer) {
		s.lists = map[string][]orders.Order{
			"available": {testOrder(orderID, "open", otherMember, nil)},
			"mine":      {testOrder(orderID, "claimed", otherMember, &crafter)},
		}
	})
	now := time.Unix(1795651210, 0)
	w := setupWatcher()
	step(t, i, w, now)
	first := orderState(t, i).Snapshot
	if first == nil || len(first.Available) != 1 || len(first.Mine) != 1 || len(first.Requested) != 0 {
		t.Fatalf("snapshot %+v", first)
	}
	if first.RefreshedAt.IsZero() || first.MaxAgeSeconds != int(orderSnapshotAge/time.Second) {
		t.Fatalf("snapshot age %+v", first)
	}
	s.edit(func(s *orderServer) {
		s.reply = func(method, path string, _ []byte, _ int) (int, string, bool) {
			if method == http.MethodGet && strings.HasSuffix(path, "/mine") {
				return 503, `{"error":"retryable"}`, true
			}
			return 0, "", false
		}
	})
	step(t, i, w, now.Add(20*time.Minute))
	state := orderState(t, i)
	if state.Snapshot == nil || !state.Snapshot.RefreshedAt.Equal(first.RefreshedAt) || len(state.Snapshot.Mine) != 1 {
		t.Fatalf("a failed read changed the snapshot: %+v", state.Snapshot)
	}
	if state.LastError != "orders_sync_failed" || state.RetryAt.IsZero() {
		t.Fatalf("the failed read was not recorded: %+v", state)
	}
	if craft := i.Store.LoadInstallerState(); craft.LastError != "" || craft.Suspended {
		t.Fatalf("the work order failure reached the craft state: %+v", craft)
	}
}

func TestOrdersRejectAReplyThatIsNotValid(t *testing.T) {
	s := startOrderServer(t)
	i, clients := orderPC(t, s)
	seedBinding(t, i, "valid-install-owner", "owner")
	writeTestFile(t, savedFile(clients[0], "owner"), orderSave("valid-install-owner", testBinding, true,
		actionCommand("cmd-claim-0001", "claim", orderID)))
	s.edit(func(s *orderServer) {
		s.reply = func(method, _ string, _ []byte, _ int) (int, string, bool) {
			if method == http.MethodPost {
				return 200, `{"order":{"id":"wo_0123456789abcdef0123456789abcdef","state":"flying"}}`, true
			}
			return 200, `{"orders":[]}`, true
		}
	})
	now := time.Unix(1795651210, 0)
	w := setupWatcher()
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	if got := receipt(t, i, "valid-install-owner", "cmd-claim-0001"); got.Outcome != "" || got.Attempts != 1 {
		t.Fatalf("a reply that is not valid was recorded as an outcome: %+v", got)
	}
	if state := orderState(t, i); state.LastError != "orders_sync_failed" || state.RetryAt.IsZero() {
		t.Fatalf("state %+v", state)
	}
}

func TestOrdersKeepPrivateResultsOutOfTheGameFolders(t *testing.T) {
	s := startOrderServer(t)
	i, clients := orderPC(t, s)
	seedBinding(t, i, "valid-install-owner", "owner")
	writeTestFile(t, savedFile(clients[0], "owner"), orderSave("valid-install-owner", testBinding, true,
		createCommand("cmd-create-0001", "request-key-0001", "Flask of the Titans", orderNote)))
	crafter := memberID
	s.edit(func(s *orderServer) {
		s.lists = map[string][]orders.Order{
			"available": {testOrder(orderID, "open", otherMember, nil)},
			"mine":      {testOrder(orderID, "claimed", otherMember, &crafter)},
			"requested": {testOrder(createdOrderID, "open", memberID, nil)},
		}
	})
	now := time.Unix(1795651210, 0)
	w := setupWatcher()
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	step(t, i, w, now.Add(20*time.Minute))
	if state := orderState(t, i); state.Snapshot == nil || len(state.Snapshot.Requested) != 1 {
		t.Fatalf("snapshot %+v", state.Snapshot)
	}
	// The game folders hold no order, no note and no member snapshot. The
	// account save is the member's own input, and the inbox of the bound
	// account is its private cache, so neither is checked for order ids. The
	// cache never holds a note or a recipe name as plain text.
	save, inbox := savedFile(clients[0], "owner"), inboxFileOf(clients[0], "owner")
	err := filepath.Walk(i.WoWPath, func(path string, info os.FileInfo, err error) error {
		if err != nil || info.IsDir() || path == save {
			return err
		}
		data, readErr := os.ReadFile(path)
		if readErr != nil {
			return readErr
		}
		secrets := []string{orderNote, orderID, createdOrderID, memberID, "Flask of the Titans"}
		if path == inbox {
			secrets = secrets[:1]
			secrets = append(secrets, "Flask of the Titans")
		}
		for _, secret := range secrets {
			if strings.Contains(string(data), secret) {
				t.Fatalf("%s holds the private work order data %q", path, secret)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	private := filepath.Join(i.Store.Dir, "installer-orders.json")
	info, err := os.Stat(private)
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("the private state file is missing or readable by others: %v %v", info, err)
	}
}

func TestOrdersDoNotSendThePendingCommandsOfAnotherKey(t *testing.T) {
	s := startOrderServer(t)
	i, clients := orderPC(t, s)
	seedBinding(t, i, "valid-install-owner", "owner")
	writeTestFile(t, savedFile(clients[0], "owner"), orderSave("valid-install-owner", testBinding, true,
		actionCommand("cmd-claim-0001", "claim", orderID)))
	crafter := memberID
	s.edit(func(s *orderServer) {
		s.lists = map[string][]orders.Order{"requested": {testOrder(createdOrderID, "open", memberID, &crafter)}}
		s.reply = func(method, path string, _ []byte, _ int) (int, string, bool) {
			if method == http.MethodPost {
				return 0, "", false
			}
			return listReply(t, s, path)
		}
	})
	now := time.Unix(1795651210, 0)
	w := setupWatcher()
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	if got := receipt(t, i, "valid-install-owner", "cmd-claim-0001"); got.Outcome != "" {
		t.Fatalf("a lost reply must stay open: %+v", got)
	}
	before := orderState(t, i).Snapshot
	if err := i.keep(otherKey, nil); err != nil {
		t.Fatal(err)
	}
	step(t, i, w, now.Add(2*sampleEvery))
	step(t, i, w, now.Add(3*sampleEvery))
	if len(s.writes()) != 1 {
		t.Fatalf("the pending command of the old key was sent under the new key: %v", s.writes())
	}
	state := orderState(t, i)
	got := state.Receipts[orders.Key("valid-install-owner", "cmd-claim-0001")]
	if got.Outcome != orders.Unconfirmed || got.Reason != "key_changed" || state.KeyID != keyID(otherKey) {
		t.Fatalf("the state was not moved to the new key: %+v", got)
	}
	if before != nil && state.Snapshot != nil && state.Snapshot.RefreshedAt.Equal(before.RefreshedAt) {
		t.Fatal("the snapshot of the old member stayed")
	}
}

func TestOrdersStopAfterARateLimitAndAfterAKeyRefusal(t *testing.T) {
	s := startOrderServer(t)
	i, clients := orderPC(t, s)
	seedBinding(t, i, "valid-install-owner", "owner")
	writeTestFile(t, savedFile(clients[0], "owner"), orderSave("valid-install-owner", testBinding, true,
		actionCommand("cmd-claim-0001", "claim", orderID)))
	s.edit(func(s *orderServer) {
		s.reply = func(method, _ string, _ []byte, _ int) (int, string, bool) {
			if method == http.MethodPost {
				return 429, `{"error":"too_many_requests"}`, true
			}
			return 200, `{"orders":[]}`, true
		}
	})
	now := time.Unix(1795651210, 0)
	w := setupWatcher()
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	state := orderState(t, i)
	if state.LastError != "too_many_requests" || state.RetryAt.Sub(now.Add(sampleEvery)) < 42*time.Second ||
		state.RetryAt.Sub(now.Add(sampleEvery)) > 43*time.Second {
		t.Fatalf("retry state %+v", state)
	}
	step(t, i, w, state.RetryAt.Add(-time.Second))
	if len(s.writes()) != 1 {
		t.Fatalf("Retry-After was not kept: %v", s.writes())
	}
	s.edit(func(s *orderServer) {
		s.reply = func(method, _ string, _ []byte, _ int) (int, string, bool) {
			if method == http.MethodPost {
				return 401, `{"error":"unauthorized"}`, true
			}
			return 200, `{"orders":[]}`, true
		}
	})
	step(t, i, w, state.RetryAt.Add(time.Second))
	if got := orderState(t, i); !got.Suspended || got.LastError != "unauthorized" {
		t.Fatalf("a key refusal did not stop the pass: %+v", got)
	}
	step(t, i, w, state.RetryAt.Add(2*sampleEvery))
	if len(s.writes()) != 2 {
		t.Fatalf("a suspended pass kept sending: %v", s.writes())
	}
	if craft := i.Store.LoadInstallerState(); craft.Suspended || craft.LastError != "" {
		t.Fatalf("the work order failure reached the craft state: %+v", craft)
	}
}

func TestOrdersTreatAnOldBackendAsUnsupported(t *testing.T) {
	s := startCraftServer(t)
	i, clients := craftPC(t, s)
	seedBinding(t, i, "valid-install-owner", "owner")
	writeTestFile(t, savedFile(clients[0], "owner"), orderSave("valid-install-owner", testBinding, true,
		actionCommand("cmd-claim-0001", "claim", orderID)))
	now := time.Unix(1795651210, 0)
	w := setupWatcher()
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	state := orderState(t, i)
	if state.LastError != "orders_unsupported" || state.RetryAt.IsZero() {
		t.Fatalf("an old backend was not recorded: %+v", state)
	}
	if len(state.Receipts) != 0 {
		t.Fatalf("an old backend left receipts: %+v", state.Receipts)
	}
	if craft := i.Store.LoadInstallerState(); craft.LastError != "" || craft.Suspended || craft.LastSync.IsZero() {
		t.Fatalf("the unsupported routes reached the craft state: %+v", craft)
	}
}

func TestOrdersSettleAnAttemptWhoseCommandLeftTheSave(t *testing.T) {
	s := startOrderServer(t)
	i, clients := orderPC(t, s)
	seedBinding(t, i, "valid-install-owner", "owner")
	file := savedFile(clients[0], "owner")
	writeTestFile(t, file, orderSave("valid-install-owner", testBinding, true, actionCommand("cmd-claim-0001", "claim", orderID)))
	s.edit(loseWriteReplies)
	now := time.Unix(1795651210, 0)
	w := setupWatcher()
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	if got := receipt(t, i, "valid-install-owner", "cmd-claim-0001"); got.Outcome != "" {
		t.Fatalf("a lost reply must stay open: %+v", got)
	}
	writeTestFile(t, file, orderSave("valid-install-owner", testBinding, true))
	retry := orderState(t, i).RetryAt
	// The new save must be sampled twice before it is read.
	step(t, i, w, retry.Add(time.Second))
	step(t, i, w, retry.Add(time.Second+sampleEvery))
	if got := receipt(t, i, "valid-install-owner", "cmd-claim-0001"); got.Outcome != orders.Unconfirmed || got.Reason != "not_queued" {
		t.Fatalf("a withdrawn command was not settled: %+v", got)
	}
	writeTestFile(t, file, orderSave("valid-install-owner", testBinding, true, actionCommand("cmd-claim-0001", "claim", orderID)))
	step(t, i, w, retry.Add(time.Second+2*sampleEvery))
	step(t, i, w, retry.Add(time.Second+3*sampleEvery))
	if len(s.writes()) != 1 {
		t.Fatalf("a withdrawn command came back: %v", s.writes())
	}
}

func TestOrdersBoundTheReceiptsWithoutReplayingAQueuedCommand(t *testing.T) {
	state := config.NewOrdersState("key")
	state.Queued = map[string][]string{"/save": {"cmd-queued"}}
	state.Installs = map[string]string{"/save": "valid-install-one"}
	at := time.Unix(1795651200, 0)
	for n := range maxSettledReceipts + 20 {
		id := fmt.Sprintf("cmd-old-%04d", n)
		state.Receipts[orders.Key("valid-install-one", id)] = orders.Receipt{
			Op: "claim", Outcome: orders.Applied, At: at.Add(time.Duration(n) * time.Second),
		}
	}
	state.Receipts[orders.Key("valid-install-one", "cmd-queued")] = orders.Receipt{Op: "claim", Outcome: orders.Applied, At: at}
	pruneOrderReceipts(&state)
	if len(state.Receipts) != maxSettledReceipts+1 {
		t.Fatalf("receipts were not bounded: %d", len(state.Receipts))
	}
	if _, kept := state.Receipts[orders.Key("valid-install-one", "cmd-queued")]; !kept {
		t.Fatal("the receipt of a queued command was dropped")
	}
	if _, dropped := state.Receipts[orders.Key("valid-install-one", "cmd-old-0000")]; dropped {
		t.Fatal("the oldest settled receipt was kept")
	}
}

func TestOrdersStatusShowsCountsWithoutPrivateData(t *testing.T) {
	s := startOrderServer(t)
	i, clients := orderPC(t, s)
	seedBinding(t, i, "valid-install-owner", "owner")
	out := &bytes.Buffer{}
	i.Out = out
	writeTestFile(t, savedFile(clients[0], "owner"), orderSave("valid-install-owner", testBinding, true,
		createCommand("cmd-create-0001", "request-key-0001", "Flask of the Titans", orderNote)))
	crafter := memberID
	s.edit(func(s *orderServer) {
		s.lists = map[string][]orders.Order{
			"available": {testOrder(orderID, "open", otherMember, nil)},
			"mine":      {testOrder(orderID, "claimed", otherMember, &crafter)},
			"requested": {testOrder(createdOrderID, "open", memberID, nil)},
		}
	})
	now := time.Unix(1795651210, 0)
	w := setupWatcher()
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	i.Status()
	got := out.String()
	for _, want := range []string{
		"Work order commands: 0 open, 1 applied, 0 refused, 0 unconfirmed",
		"Work order lists: 1 available, 1 mine, 1 requested",
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("status %q does not show %q", got, want)
		}
	}
	for _, secret := range []string{orderNote, orderID, createdOrderID, memberID, otherMember, "Flask of the Titans", testKey} {
		if strings.Contains(got, secret) {
			t.Fatalf("the status shows the private data %q: %q", secret, got)
		}
	}
}

func TestOrdersBoundTheSendsOfOnePass(t *testing.T) {
	s := startOrderServer(t)
	i, clients := orderPC(t, s)
	seedBinding(t, i, "valid-install-owner", "owner")
	var commands []string
	for n := 1; n <= 4; n++ {
		commands = append(commands, createCommand(
			fmt.Sprintf("cmd-create-%04d", n), fmt.Sprintf("request-key-%04d", n), "Flask of the Titans", orderNote))
	}
	writeTestFile(t, savedFile(clients[0], "owner"), orderSave("valid-install-owner", testBinding, true, commands...))
	now := time.Unix(1795651210, 0)
	w := setupWatcher()
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	if len(s.writes()) != maxOrderSends {
		t.Fatalf("one pass sent %d commands: %v", len(s.writes()), s.writes())
	}
	seen := map[string]bool{}
	for n := range 6 {
		step(t, i, w, now.Add(time.Duration(n+2)*sampleEvery))
	}
	if len(s.writes()) != 4 {
		t.Fatalf("the queue was not drained: %v", s.writes())
	}
	for n := range 4 {
		body := s.body(n)
		key := fmt.Sprintf("request-key-%04d", n+1)
		if seen[key] || !strings.Contains(body, `"request_key":"`+key+`"`) {
			t.Fatalf("command %d was sent twice or with the wrong key: %s", n, body)
		}
		seen[key] = true
	}
}

func TestOrdersSendOnlyTheBoundAccount(t *testing.T) {
	s := startOrderServer(t)
	i, clients := orderPC(t, s)
	seedBinding(t, i, "valid-install-one", "one")
	// Two accounts of this client queue the same command id. Only the bound
	// account is read for its commands.
	writeTestFile(t, savedFile(clients[0], "one"), orderSave("valid-install-one", testBinding, true,
		createCommand("cmd-create-0001", "request-key-one", "Flask of the Titans", orderNote)))
	writeTestFile(t, savedFile(clients[0], "two"), orderSave("valid-install-two", testBinding, true,
		createCommand("cmd-create-0001", "request-key-two", "Flask of the Titans", orderNote)))
	now := time.Unix(1795651210, 0)
	w := setupWatcher()
	for n := range 4 {
		step(t, i, w, now.Add(time.Duration(n)*20*time.Minute))
	}
	if len(s.writes()) != 1 {
		t.Fatalf("only the bound account may send: %v", s.writes())
	}
	if body := s.body(0); !strings.Contains(body, `"request_key":"request-key-one"`) {
		t.Fatalf("the write went to the wrong account: %s", body)
	}
	state := orderState(t, i)
	if got := state.Receipts[orders.Key("valid-install-one", "cmd-create-0001")]; got.Outcome != orders.Applied {
		t.Fatalf("the bound account was not applied: %+v", got)
	}
	if _, sent := state.Receipts[orders.Key("valid-install-two", "cmd-create-0001")]; sent {
		t.Fatal("the unbound account left a receipt")
	}
	if len(state.Queued) != 1 || len(state.Installs) != 1 {
		t.Fatalf("an unbound save was queued: %+v %+v", state.Installs, state.Queued)
	}
}

func TestOrdersRefuseACommandThatChangedUnderItsID(t *testing.T) {
	s := startOrderServer(t)
	i, clients := orderPC(t, s)
	seedBinding(t, i, "valid-install-owner", "owner")
	file := savedFile(clients[0], "owner")
	writeTestFile(t, file, orderSave("valid-install-owner", testBinding, true, actionCommand("cmd-claim-0001", "claim", orderID)))
	s.edit(loseWriteReplies)
	now := time.Unix(1795651210, 0)
	w := setupWatcher()
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	if got := receipt(t, i, "valid-install-owner", "cmd-claim-0001"); got.Outcome != "" || got.Attempts != 1 {
		t.Fatalf("a lost reply must stay open: %+v", got)
	}
	// The save keeps the id and changes the order of the command.
	writeTestFile(t, file, orderSave("valid-install-owner", testBinding, true,
		actionCommand("cmd-claim-0001", "claim", createdOrderID)))
	retry := orderState(t, i).RetryAt
	for n := range 4 {
		step(t, i, w, retry.Add(time.Second+time.Duration(n)*sampleEvery))
	}
	if got := receipt(t, i, "valid-install-owner", "cmd-claim-0001"); got.Outcome != orders.Refused || got.Reason != "command_changed" {
		t.Fatalf("the changed command was not refused: %+v", got)
	}
	if len(s.writes()) != 1 {
		t.Fatalf("the changed command was sent: %v", s.writes())
	}
}

func TestOrdersSyncRunsUnderTheInstallerLock(t *testing.T) {
	t.Parallel()
	s := startOrderServer(t)
	i, clients := orderPC(t, s)
	seedBinding(t, i, "valid-install-owner", "owner")
	writeTestFile(t, savedFile(clients[0], "owner"), orderSave("valid-install-owner", testBinding, true,
		createCommand("cmd-create-0001", "request-key-0001", "Flask of the Titans", orderNote)))
	if err := i.Sync(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(s.writes()) != 1 {
		t.Fatalf("the manual sync did not send the queued command: %v", s.writes())
	}
	if got := receipt(t, i, "valid-install-owner", "cmd-create-0001"); got.Outcome != orders.Applied {
		t.Fatalf("receipt %+v", got)
	}
}

// A Worker with the combined route gives the three lists of a full pass in one request.
func TestOrdersReadTheThreeListsInOneRequestFromANewWorker(t *testing.T) {
	s := startOrderServer(t)
	s.edit(func(s *orderServer) {
		s.combined = true
		s.lists["available"] = []orders.Order{testOrder(orderID, "open", otherMember, nil)}
	})
	i, clients := orderPC(t, s)
	seedBinding(t, i, "valid-install-owner", "owner")
	writeTestFile(t, savedFile(clients[0], "owner"), orderSave("valid-install-owner", testBinding, true))
	now := time.Unix(1795651210, 0)
	w := setupWatcher()
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	snapshot := orderState(t, i).Snapshot
	if snapshot == nil || len(snapshot.Available) != 1 || snapshot.Mine == nil || snapshot.Requested == nil {
		t.Fatalf("snapshot %+v", snapshot)
	}
	if got := s.reads("lists"); got != 1 {
		t.Fatalf("the combined route was asked %d times", got)
	}
	for _, list := range []string{"available", "mine", "requested"} {
		if s.reads(list) != 0 {
			t.Fatalf("list %s was read one by one", list)
		}
	}
}

func TestOrdersReturnToTheCombinedRouteAfterA404(t *testing.T) {
	s := startOrderServer(t)
	s.edit(func(s *orderServer) {
		s.lists["available"] = []orders.Order{testOrder(orderID, "open", otherMember, nil)}
	})
	i, clients := orderPC(t, s)
	seedBinding(t, i, "valid-install-owner", "owner")
	writeTestFile(t, savedFile(clients[0], "owner"), orderSave("valid-install-owner", testBinding, true))
	now := time.Unix(1795651210, 0)
	w := setupWatcher()
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	snapshot := orderState(t, i).Snapshot
	if snapshot == nil || len(snapshot.Available) != 1 || snapshot.Mine == nil || snapshot.Requested == nil {
		t.Fatalf("snapshot %+v", snapshot)
	}
	s.edit(func(s *orderServer) {
		s.combined = true
	})
	w.nextRefresh = time.Time{}
	step(t, i, w, now.Add(15*time.Minute))
	if got := s.reads("lists"); got != 1 {
		t.Fatalf("an old Worker was asked for the combined route %d times", got)
	}
	for _, list := range []string{"available", "mine", "requested"} {
		if s.reads(list) != 2 {
			t.Fatalf("list %s was read %d times in two full passes", list, s.reads(list))
		}
	}
	if state := orderState(t, i); state.Snapshot == nil || state.Snapshot.Revision != 2 || state.LastError != "" {
		t.Fatalf("state %+v", state)
	}
	w.nextRefresh = time.Time{}
	step(t, i, w, now.Add(30*time.Minute+sampleEvery))
	if got := s.reads("lists"); got != 2 {
		t.Fatalf("the combined route got %d requests after 30 minutes, want 2", got)
	}
	for _, list := range []string{"available", "mine", "requested"} {
		if got := s.reads(list); got != 2 {
			t.Fatalf("the legacy %s route got %d requests, want 2", list, got)
		}
	}
	if state := orderState(t, i); state.Snapshot == nil || state.Snapshot.Revision != 3 || state.LastError != "" {
		t.Fatalf("state %+v", state)
	}
}
