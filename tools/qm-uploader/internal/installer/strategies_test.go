package installer

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/wow"
)

const strategyRevision = "s1-00000000000000000000000000000000000000000000000000000000000000aa"

func strategyBody(revision, boss string) string {
	reply := map[string]any{
		"schema": 1, "revision": revision,
		"nights": []any{map[string]any{"key": "wednesday", "label": "Wednesday"}}, "my_nights": []any{"wednesday"},
		"strategies": []any{map[string]any{
			"id": 1, "night": "wednesday", "boss": boss, "boss_key": strings.ToLower(boss), "summary": "Use ||c codes never.",
			"phases":       []any{map[string]any{"name": "P1", "lines": []any{"Kill adds."}}},
			"cooldowns":    []any{},
			"pull_check":   map[string]any{"buffs": []any{}, "consumables": []any{}, "resistances": []any{}},
			"confirmed_at": "2026-12-05T18:00:00.000Z",
		}},
	}
	raw, _ := json.Marshal(reply)
	return string(raw)
}

type strategyServer struct {
	status   atomic.Int32
	body     atomic.Value
	requests atomic.Int32
}

func newStrategyFixture(t *testing.T, body string) (*strategyServer, *watcher, *api.Client, []string) {
	t.Helper()
	s := &strategyServer{}
	s.body.Store(body)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.requests.Add(1)
		if r.Method != http.MethodGet || r.URL.Path != "/api/addon/strategies" || !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") {
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
		}
		if status := int(s.status.Load()); status != 0 {
			w.WriteHeader(status)
			_, _ = w.Write([]byte(`{"error":"test_refusal"}`))
			return
		}
		_, _ = w.Write([]byte(s.body.Load().(string)))
	}))
	t.Cleanup(server.Close)
	client, err := api.New(server.URL, testKey, "test")
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	clients := []string{filepath.Join(root, "_classic_beta_"), filepath.Join(root, "_second_")}
	for _, path := range clients {
		writeTestFile(t, filepath.Join(wow.AddonDir(path), "TigerQuartermaster.toc"), "## Interface: 16001\n")
	}
	w := setupWatcher()
	w.discover(clients)
	return s, w, client, clients
}

func strategyFile(client string) string {
	return filepath.Join(wow.AddonDir(client), strategyDataFile)
}

func TestStrategiesAreWrittenToEveryClientAndAnUnchangedRevisionIsNotWrittenAgain(t *testing.T) {
	s, w, c, clients := newStrategyFixture(t, strategyBody(strategyRevision, "Kael"))
	now := time.Unix(1795651200, 0)
	if err := w.syncStrategies(context.Background(), c, now); err != nil {
		t.Fatal(err)
	}
	first := map[string][]byte{}
	for _, client := range clients {
		data, err := os.ReadFile(strategyFile(client))
		if err != nil || !strings.Contains(string(data), "\n  [\"revision\"] = \""+strategyRevision+"\",\n") || !strings.Contains(string(data), `"Use ||c codes never."`) {
			t.Fatalf("file of %s: %v\n%s", client, err, data)
		}
		first[client] = data
	}
	// The same revision later: the generated_at time would change if the file were written again.
	if err := w.syncStrategies(context.Background(), c, now.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	for _, client := range clients {
		data, _ := os.ReadFile(strategyFile(client))
		if string(data) != string(first[client]) {
			t.Fatalf("an unchanged revision rewrote the file of %s", client)
		}
	}
	// A new revision replaces the file. A client that lost its file gets it back.
	s.body.Store(strategyBody("s1-"+strings.Repeat("b", 64), "Vashj"))
	_ = os.Remove(strategyFile(clients[1]))
	if err := w.syncStrategies(context.Background(), c, now.Add(2*time.Hour)); err != nil {
		t.Fatal(err)
	}
	for _, client := range clients {
		data, err := os.ReadFile(strategyFile(client))
		if err != nil || !strings.Contains(string(data), `"Vashj"`) || strings.Contains(string(data), `"Kael"`) {
			t.Fatalf("file of %s after a change: %v\n%s", client, err, data)
		}
	}
}

func TestAnErrorKeepsTheOldStrategyFile(t *testing.T) {
	s, w, c, clients := newStrategyFixture(t, strategyBody(strategyRevision, "Kael"))
	if err := w.syncStrategies(context.Background(), c, time.Unix(1795651200, 0)); err != nil {
		t.Fatal(err)
	}
	old, _ := os.ReadFile(strategyFile(clients[0]))
	// Each of these gives an error and must not touch the file.
	for _, status := range []int32{401, 404, 429, 500, 503} {
		s.status.Store(status)
		if err := w.syncStrategies(context.Background(), c, time.Unix(1795654800, 0)); err == nil {
			t.Fatalf("status %d gave no error", status)
		}
	}
	s.status.Store(0)
	for _, body := range []string{"not json", `{"schema":2}`, strategyBody("s1-"+strings.Repeat("c", 64), "Bad|cff0000ff")} {
		s.body.Store(body)
		if err := w.syncStrategies(context.Background(), c, time.Unix(1795654800, 0)); err == nil {
			t.Fatalf("a bad reply gave no error: %.40s", body)
		}
	}
	for _, client := range clients {
		data, _ := os.ReadFile(strategyFile(client))
		if string(data) != string(old) {
			t.Fatalf("an error changed the file of %s", client)
		}
	}
}

func TestAPassNeverFailsBecauseOfTheStrategies(t *testing.T) {
	s, w, c, clients := newStrategyFixture(t, "")
	s.status.Store(404)
	_ = w.syncStrategies(context.Background(), c, time.Unix(1795651200, 0))
	if s.requests.Load() != 1 {
		t.Fatalf("requests: %d", s.requests.Load())
	}
	if _, err := os.Stat(strategyFile(clients[0])); !os.IsNotExist(err) {
		t.Fatal("a refused request made a file")
	}
}

func TestNoClientMeansNoRequest(t *testing.T) {
	s, w, c, _ := newStrategyFixture(t, strategyBody(strategyRevision, "Kael"))
	w.discover(nil)
	if err := w.syncStrategies(context.Background(), c, time.Unix(1, 0)); err != nil || s.requests.Load() != 0 {
		t.Fatalf("err %v requests %d", err, s.requests.Load())
	}
}

func TestAFileOfAnOlderInstallerWithTheSameRevisionIsWrittenAgainWithTheConsumableIDs(t *testing.T) {
	body := func(withIDs bool) string {
		var reply map[string]any
		_ = json.Unmarshal([]byte(strategyBody(strategyRevision, "Kael")), &reply)
		check := reply["strategies"].([]any)[0].(map[string]any)["pull_check"].(map[string]any)
		check["consumables"] = []any{"Flask"}
		if withIDs {
			check["consumable_ids"] = []any{map[string]any{"name": "Flask", "item_id": 13458, "aura_spell_id": 17546}}
		}
		raw, _ := json.Marshal(reply)
		return string(raw)
	}
	s, w, c, clients := newStrategyFixture(t, body(false))
	now := time.Unix(1795651200, 0)
	if err := w.syncStrategies(context.Background(), c, now); err != nil {
		t.Fatal(err)
	}
	// The server now sends the IDs under the same revision.
	s.body.Store(body(true))
	if err := w.syncStrategies(context.Background(), c, now.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	for _, client := range clients {
		data, err := os.ReadFile(strategyFile(client))
		if err != nil || !strings.Contains(string(data), `["item_id"] = 13458`) || !strings.Contains(string(data), `["aura_spell_id"] = 17546`) {
			t.Fatalf("file of %s lacks the IDs: %v\n%s", client, err, data)
		}
	}
}
