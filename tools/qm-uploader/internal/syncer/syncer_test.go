package syncer

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/lua"
)

func savedVariables(acked int, seqs ...int) string {
	return savedVariablesOf("q8f3k2abcdefghij", acked, seqs...)
}

// savedVariablesOf is the saved file of one game account: its install id, its acked seq and its outbox.
func savedVariablesOf(installID string, acked int, seqs ...int) string {
	var b strings.Builder

	fmt.Fprintf(&b, "TigerQuartermasterDB = {\n\t[\"schema\"] = 2,\n\t[\"install_id\"] = %q,\n\t[\"next_seq\"] = %d,\n\t[\"acked_seq\"] = %d,\n\t[\"outbox\"] = {\n", installID, len(seqs)+1, acked)

	for i, seq := range seqs {
		fmt.Fprintf(&b, "\t\t{\n\t\t\t[\"seq\"] = %d,\n\t\t\t[\"kind\"] = \"roster\",\n\t\t\t[\"at\"] = 1795651200,\n\t\t\t[\"members\"] = {\n\t\t\t\t{\n\t\t\t\t\t[\"name\"] = \"Alder Stone\",\n\t\t\t\t}, -- [1]\n\t\t\t},\n\t\t}, -- [%d]\n", seq, i+1)
	}

	b.WriteString("\t},\n\t[\"ui\"] = {\n\t\t[\"x\"] = 1,\n\t},\n}\n")

	return b.String()
}

func TestParseOutboxSlicesByAckedSeq(t *testing.T) {
	ob, err := ParseOutbox([]byte(savedVariables(3, 2, 3, 4, 5)))
	if err != nil {
		t.Fatal(err)
	}

	if ob.InstallID != "q8f3k2abcdefghij" || ob.AckedSeq != 3 || len(ob.Events) != 4 {
		t.Fatalf("%+v", ob)
	}

	got, err := Pending(ob.Events, ob.AckedSeq)
	if err != nil {
		t.Fatal(err)
	}

	if len(got) != 2 || got[0].Seq != 4 || got[1].Seq != 5 {
		t.Fatalf("pending: %+v", got)
	}

	var ev map[string]any

	if err := json.Unmarshal(got[0].Raw, &ev); err != nil || ev["kind"] != "roster" || ev["members"].([]any)[0].(map[string]any)["name"] != "Alder Stone" {
		t.Fatalf("event json: %s %v", got[0].Raw, err)
	}
}

func pendingRoster(t *testing.T, saved string) []byte {
	t.Helper()
	ob, err := ParseOutbox([]byte(saved))
	if err != nil {
		t.Fatal(err)
	}

	got, err := Pending(ob.Events, ob.AckedSeq)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || ob.Skipped != 0 {
		t.Fatalf("pending: %+v skipped %d", got, ob.Skipped)
	}

	return got[0].Raw
}

func TestParseOutboxKeepsGuildRosterNamesForTheBot(t *testing.T) {
	saved := "TigerQuartermasterDB = {\n\t[\"schema\"] = 2,\n\t[\"install_id\"] = \"q8f3k2abcdefghij\",\n\t[\"next_seq\"] = 2,\n\t[\"acked_seq\"] = 0,\n\t[\"outbox\"] = {\n" +
		"\t\t{\n\t\t\t[\"seq\"] = 1,\n\t\t\t[\"kind\"] = \"guild_roster\",\n\t\t\t[\"at\"] = 1795651200,\n\t\t\t[\"guild\"] = \"Tiger Team\",\n\t\t\t[\"count\"] = 2,\n\t\t\t[\"names\"] = {\n\t\t\t\t\"Alder\", -- [1]\n\t\t\t\t\"Birch\", -- [2]\n\t\t\t},\n\t\t}, -- [1]\n\t},\n}\n"

	raw := pendingRoster(t, saved)
	var ev struct {
		Kind  string   `json:"kind"`
		Guild string   `json:"guild"`
		Count int      `json:"count"`
		Names []string `json:"names"`
	}

	if err := json.Unmarshal(raw, &ev); err != nil {
		t.Fatal(err)
	}

	if ev.Kind != "guild_roster" || ev.Guild != "Tiger Team" || ev.Count != 2 || strings.Join(ev.Names, ",") != "Alder,Birch" {
		t.Fatalf("event json: %s", raw)
	}
}

func TestParseOutboxKeepsGuildRosterLevelsInNameOrder(t *testing.T) {
	saved := "TigerQuartermasterDB = {\n\t[\"schema\"] = 2,\n\t[\"install_id\"] = \"q8f3k2abcdefghij\",\n\t[\"next_seq\"] = 2,\n\t[\"acked_seq\"] = 0,\n\t[\"outbox\"] = {\n" +
		"\t\t{\n\t\t\t[\"seq\"] = 1,\n\t\t\t[\"kind\"] = \"guild_roster\",\n\t\t\t[\"at\"] = 1795651200,\n\t\t\t[\"guild\"] = \"Tiger Team\",\n\t\t\t[\"count\"] = 3,\n\t\t\t[\"names\"] = {\n\t\t\t\t\"Alder\", -- [1]\n\t\t\t\t\"Birch\", -- [2]\n\t\t\t\t\"Cedar\", -- [3]\n\t\t\t},\n\t\t\t[\"levels\"] = {\n\t\t\t\t60, -- [1]\n\t\t\t\t0, -- [2]\n\t\t\t\t12, -- [3]\n\t\t\t},\n\t\t}, -- [1]\n\t},\n}\n"

	raw := pendingRoster(t, saved)
	var ev struct {
		Names  []string `json:"names"`
		Levels []int    `json:"levels"`
	}

	if err := json.Unmarshal(raw, &ev); err != nil {
		t.Fatal(err)
	}

	if strings.Join(ev.Names, ",") != "Alder,Birch,Cedar" || len(ev.Levels) != 3 || ev.Levels[0] != 60 || ev.Levels[1] != 0 || ev.Levels[2] != 12 {
		t.Fatalf("event json: %s", raw)
	}
}

func TestPendingSortsAndDropsRepeats(t *testing.T) {
	events := []Event{{Seq: 5}, {Seq: 3}, {Seq: 5}, {Seq: 4}}
	got, err := Pending(events, 3)

	if err != nil || len(got) != 2 || got[0].Seq != 4 || got[1].Seq != 5 {
		t.Fatalf("%+v %v", got, err)
	}
}

func TestFirstBatchLimits(t *testing.T) {
	var events []Event

	for i := 1; i <= 1200; i++ {
		events = append(events, Event{Seq: int64(i), Raw: json.RawMessage(`{"seq":1}`)})
	}

	if got := FirstBatch(events, MaxBatchEvents, MaxBatchBytes); len(got) != 500 {
		t.Fatalf("count limit: %d", len(got))
	}

	big := []Event{{Seq: 1, Raw: json.RawMessage(strings.Repeat("x", 150000))}, {Seq: 2, Raw: json.RawMessage(strings.Repeat("x", 150000))}}

	if got := FirstBatch(big, 500, MaxBatchBytes); len(got) != 1 {
		t.Fatalf("byte limit: %d", len(got))
	}

	huge := []Event{{Seq: 1, Raw: json.RawMessage(strings.Repeat("x", 300000))}}

	if got := FirstBatch(huge, 500, MaxBatchBytes); len(got) != 1 {
		t.Fatal("a single large event must still be taken")
	}
}

func TestParseOutboxRefusals(t *testing.T) {
	cases := map[string]string{
		"malformed lua":    `TigerQuartermasterDB = { ["install_id"] = "q8f3k2abcdefghij"`,
		"no db":            `OtherDB = {}`,
		"no install id":    `TigerQuartermasterDB = { ["outbox"] = {} }`,
		"bad install id":   `TigerQuartermasterDB = { ["install_id"] = "short" }`,
		"code in file":     `TigerQuartermasterDB = os.execute("x")`,
		"outbox not table": `TigerQuartermasterDB = { ["install_id"] = "q8f3k2abcdefghij", ["outbox"] = 5 }`,
	}

	for name, src := range cases {
		if _, err := ParseOutbox([]byte(src)); err == nil {
			t.Errorf("%s: want an error", name)
		}
	}
}

func TestInvalidEventsAreSkippedAndCounted(t *testing.T) {
	src := `TigerQuartermasterDB = { ["install_id"] = "q8f3k2abcdefghij", ["outbox"] = {
		{ ["seq"] = 1, ["kind"] = "roster", ["at"] = 1795651200 },
		{ ["kind"] = "roster", ["at"] = 1795651200 },
		"junk",
	} }`
	ob, err := ParseOutbox([]byte(src))
	if err != nil || len(ob.Events) != 1 || ob.Skipped != 2 {
		t.Fatalf("%+v %v", ob, err)
	}
}

func TestOutboxEventKeepsItsRaidAndPackage(t *testing.T) {
	src := `TigerQuartermasterDB = { ["install_id"] = "q8f3k2abcdefghij", ["outbox"] = {
		{ ["seq"] = 1, ["kind"] = "roster", ["at"] = 1795651200, ["raid_id"] = 513, ["package_id"] = "p513-3" },
	} }`

	ob, err := ParseOutbox([]byte(src))
	if err != nil || len(ob.Events) != 1 {
		t.Fatalf("%+v %v", ob, err)
	}

	var sent struct {
		RaidID    int64  `json:"raid_id"`
		PackageID string `json:"package_id"`
	}

	if err := json.Unmarshal(ob.Events[0].Raw, &sent); err != nil || sent.RaidID != 513 || sent.PackageID != "p513-3" {
		t.Fatalf("the upload lost the raid or the package: %s", ob.Events[0].Raw)
	}
}

// fakeServer acks every seq it receives, like a healthy bot.
type fakeServer struct {
	mu       sync.Mutex
	acked    int64
	batches  []int
	states   int
	maxBody  int // events above this give 413
	failWith error
	state    string
}

func (f *fakeServer) Sync(_ context.Context, id string, events []json.RawMessage, _ string) (api.SyncReply, error) {
	f.mu.Lock()
	defer f.mu.Unlock()

	if f.failWith != nil {
		return api.SyncReply{}, f.failWith
	}

	if f.maxBody > 0 && len(events) > f.maxBody {
		return api.SyncReply{}, &api.Error{Status: 413, Code: "too_large"}
	}

	f.batches = append(f.batches, len(events))

	for _, raw := range events {
		var ev struct{ Seq int64 }

		_ = json.Unmarshal(raw, &ev)

		if ev.Seq == f.acked+1 {
			f.acked = ev.Seq
		}
	}

	return f.reply(), nil
}

func (f *fakeServer) State(context.Context, string, string) (api.SyncReply, error) {
	f.mu.Lock()
	defer f.mu.Unlock()

	f.states++

	return f.reply(), nil
}

func (f *fakeServer) reply() api.SyncReply {
	state := f.state

	if state == "" {
		state = fmt.Sprintf(`{"schema":1,"acked_seq":%d,"guild":"Tiger Team"}`, f.acked)
	}

	return api.SyncReply{AckedSeq: f.acked, State: json.RawMessage(state)}
}

func newSyncer(t *testing.T, srv Server) (*Syncer, string, string) {
	t.Helper()

	store, err := config.Open(filepath.Join(t.TempDir(), "cfg"))
	if err != nil {
		t.Fatal(err)
	}

	addon := filepath.Join(t.TempDir(), "TigerQuartermaster")
	_ = os.MkdirAll(addon, 0o755)

	file := filepath.Join(t.TempDir(), "TigerQuartermaster.lua")

	return &Syncer{API: srv, Store: store, Log: store.NewLog(), AddonDir: addon}, file, addon
}

func TestSyncFileSendsInBatchesOf500AndWritesData(t *testing.T) {
	srv := &fakeServer{}
	s, file, addon := newSyncer(t, srv)

	seqs := make([]int, 1100)
	for i := range seqs {
		seqs[i] = i + 1
	}

	_ = os.WriteFile(file, []byte(savedVariables(0, seqs...)), 0o644)

	res, err := s.SyncFile(context.Background(), file)
	if err != nil {
		t.Fatal(err)
	}

	if fmt.Sprint(srv.batches) != "[500 500 100]" || res.Sent != 1100 || res.Acked != 1100 || !res.Wrote {
		t.Fatalf("batches %v result %+v", srv.batches, res)
	}

	data, err := os.ReadFile(filepath.Join(addon, "Data.lua"))
	if err != nil {
		t.Fatal(err)
	}

	vars, err := lua.Parse(data)
	if err != nil {
		t.Fatalf("Data.lua must parse: %v", err)
	}

	st, _ := lua.ToJSON(vars["TigerQuartermasterData"])

	acked, _ := st.(map[string]any)["acked"].(map[string]any)

	if st.(map[string]any)["guild"] != "Tiger Team" || acked["q8f3k2abcdefghij"] != json.Number("1100") {
		t.Fatalf("Data.lua: %s", data)
	}

	if s.Store.LoadState().Acked["q8f3k2abcdefghij"] != 1100 {
		t.Fatal("acked seq not saved")
	}
}

func TestSyncFileSkipsAckedEventsAndUsesStateOnlyWhenNothingPending(t *testing.T) {
	srv := &fakeServer{acked: 4}
	s, file, _ := newSyncer(t, srv)

	_ = os.WriteFile(file, []byte(savedVariables(4, 3, 4)), 0o644)

	res, err := s.SyncFile(context.Background(), file)
	if err != nil || res.Sent != 0 || len(srv.batches) != 0 || srv.states != 1 {
		t.Fatalf("%+v %v batches=%v states=%d", res, err, srv.batches, srv.states)
	}
}

func TestStoredAckBeatsStaleFile(t *testing.T) {
	srv := &fakeServer{acked: 6}
	s, file, _ := newSyncer(t, srv)

	_ = s.Store.UpdateState(func(st *config.State) { st.Acked["q8f3k2abcdefghij"] = 6 })
	_ = os.WriteFile(file, []byte(savedVariables(0, 5, 6)), 0o644) // the addon was not reloaded yet

	if res, err := s.SyncFile(context.Background(), file); err != nil || res.Sent != 0 {
		t.Fatalf("%+v %v", res, err)
	}
}

func TestSyncFileHalvesBatchOn413(t *testing.T) {
	srv := &fakeServer{maxBody: 100}
	s, file, _ := newSyncer(t, srv)

	seqs := make([]int, 300)
	for i := range seqs {
		seqs[i] = i + 1
	}

	_ = os.WriteFile(file, []byte(savedVariables(0, seqs...)), 0o644)

	res, err := s.SyncFile(context.Background(), file)
	if err != nil || res.Sent != 300 {
		t.Fatalf("%+v %v", res, err)
	}

	for _, n := range srv.batches {
		if n > 100 {
			t.Fatalf("batch of %d went through", n)
		}
	}
}

func TestSyncFileStopsWhenServerDoesNotAckAGap(t *testing.T) {
	srv := &fakeServer{}
	s, file, _ := newSyncer(t, srv)

	_ = os.WriteFile(file, []byte(savedVariables(0, 2, 3)), 0o644) // seq 1 is missing, so the server acks nothing

	res, err := s.SyncFile(context.Background(), file)
	if !errors.Is(err, ErrSequenceGap) || len(srv.batches) != 1 || res.Acked != 0 {
		t.Fatalf("must stop after one call and report the gap: %+v %v %v", res, err, srv.batches)
	}
}

func TestRevokedTokenReturnsErrorAndKeepsFiles(t *testing.T) {
	srv := &fakeServer{failWith: &api.Error{Status: 401, Code: "unauthorized"}}
	s, file, addon := newSyncer(t, srv)

	_ = os.WriteFile(filepath.Join(addon, "Data.lua"), []byte("TigerQuartermasterData = {}\n"), 0o644)
	_ = os.WriteFile(file, []byte(savedVariables(0, 1)), 0o644)

	_, err := s.SyncFile(context.Background(), file)

	if !api.IsRevoked(err) {
		t.Fatalf("want a revoked error, got %v", err)
	}

	if data, _ := os.ReadFile(filepath.Join(addon, "Data.lua")); string(data) != "TigerQuartermasterData = {}\n" {
		t.Fatal("Data.lua must not change after a refusal")
	}
}

func TestMalformedSavedFileDoesNotSendOrWrite(t *testing.T) {
	srv := &fakeServer{}
	s, file, addon := newSyncer(t, srv)

	_ = os.WriteFile(file, []byte(`TigerQuartermasterDB = { ["install_id"] = "q8f3k2abcdefghij", ["outbox"] = {`), 0o644)

	if _, err := s.SyncFile(context.Background(), file); err == nil {
		t.Fatal("want an error")
	}

	if len(srv.batches) != 0 || srv.states != 0 {
		t.Fatal("nothing may be sent")
	}

	if _, err := os.Stat(filepath.Join(addon, "Data.lua")); err == nil {
		t.Fatal("Data.lua must not be written")
	}
}

func TestMissingAddonFolderIsReported(t *testing.T) {
	srv := &fakeServer{}
	s, file, addon := newSyncer(t, srv)

	_ = os.RemoveAll(addon)
	_ = os.WriteFile(file, []byte(savedVariables(0, 1)), 0o644)

	res, err := s.SyncFile(context.Background(), file)

	if err == nil || res.Sent != 1 {
		t.Fatalf("events must be sent, and the missing folder reported: %+v %v", res, err)
	}

	if _, e := os.Stat(addon); e == nil {
		t.Fatal("the addon folder must not be created")
	}
}

func TestWriteDataIsAtomicAndSkipsSameBytes(t *testing.T) {
	dir := t.TempDir()

	if wrote, err := WriteData(dir, []byte("a")); err != nil || !wrote {
		t.Fatal(wrote, err)
	}

	if wrote, err := WriteData(dir, []byte("a")); err != nil || wrote {
		t.Fatal("the same bytes must not be written again", wrote, err)
	}

	if wrote, err := WriteData(dir, []byte("b")); err != nil || !wrote {
		t.Fatal(wrote, err)
	}

	if data, _ := os.ReadFile(filepath.Join(dir, "Data.lua")); string(data) != "b" {
		t.Fatalf("%q", data)
	}

	entries, _ := os.ReadDir(dir)

	if len(entries) != 1 {
		t.Fatalf("temporary files left: %v", entries)
	}
}

func TestRenderDataEscapesStrings(t *testing.T) {
	text, err := RenderData(json.RawMessage(`{"schema":2,"notes":["2 names \"x\"]] os.exit() --"]}`), map[string]int64{"q8f3k2abcdefghij": 9})
	if err != nil {
		t.Fatal(err)
	}

	vars, err := lua.Parse(text)
	if err != nil || len(vars) != 1 {
		t.Fatalf("%v %s", err, text)
	}

	if !strings.Contains(string(text), `["q8f3k2abcdefghij"] = 9`) {
		t.Fatalf("the acked map must be filled in:\n%s", text)
	}

	if _, err := RenderData(json.RawMessage(`[1]`), nil); err == nil {
		t.Fatal("a state that is not an object must fail")
	}
}

// installsServer is a bot that keeps an acked seq for each install, and sends the acked map of every install of the PC in the state.
type installsServer struct {
	acked map[string]int64
}

func (f *installsServer) Sync(_ context.Context, id string, events []json.RawMessage, _ string) (api.SyncReply, error) {
	for _, raw := range events {
		var ev struct{ Seq int64 }

		_ = json.Unmarshal(raw, &ev)

		if ev.Seq == f.acked[id]+1 {
			f.acked[id] = ev.Seq
		}
	}

	return f.reply(id)
}

func (f *installsServer) State(_ context.Context, id, _ string) (api.SyncReply, error) {
	return f.reply(id)
}

func (f *installsServer) reply(id string) (api.SyncReply, error) {
	state, err := json.Marshal(map[string]any{"schema": 2, "guild": "Tiger Team", "acked": f.acked})

	return api.SyncReply{AckedSeq: f.acked[id], State: state}, err
}

func TestDataLuaAcksEachGameAccountOfThePC(t *testing.T) {
	srv := &installsServer{acked: map[string]int64{}}
	s, _, addon := newSyncer(t, srv)
	dir := t.TempDir()
	first := filepath.Join(dir, "First.lua")
	second := filepath.Join(dir, "Second.lua")

	_ = os.WriteFile(first, []byte(savedVariablesOf("accountone000001", 0, 1, 2, 3)), 0o644)
	_ = os.WriteFile(second, []byte(savedVariablesOf("accounttwo000002", 0, 1)), 0o644)

	for _, file := range []string{first, second} {
		if _, err := s.SyncFile(context.Background(), file); err != nil {
			t.Fatal(err)
		}
	}

	data, _ := os.ReadFile(filepath.Join(addon, "Data.lua"))
	vars, err := lua.Parse(data)
	if err != nil {
		t.Fatal(err)
	}

	st, _ := lua.ToJSON(vars["TigerQuartermasterData"])
	state, _ := st.(map[string]any)
	acked, _ := state["acked"].(map[string]any)

	if acked["accountone000001"] != json.Number("3") || acked["accounttwo000002"] != json.Number("1") {
		t.Fatalf("each account must read its own acked seq:\n%s", data)
	}

	if _, has := state["acked_seq"]; has {
		t.Fatalf("one acked_seq for both accounts drops the events of the other account:\n%s", data)
	}
}

func TestRenderDataKeepsTheServerAckAndAddsTheOtherInstalls(t *testing.T) {
	text, err := RenderData(json.RawMessage(`{"schema":2,"acked":{"accountone000001":5}}`), map[string]int64{"accountone000001": 2, "accounttwo000002": 7})
	if err != nil {
		t.Fatal(err)
	}

	if !strings.Contains(string(text), `["accountone000001"] = 5`) || !strings.Contains(string(text), `["accounttwo000002"] = 7`) {
		t.Fatalf("the server's ack wins, and every install that this PC synced is listed:\n%s", text)
	}
}

func etagSyncer(t *testing.T, addon string) *Syncer {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		const etag = `"state-v1"`
		w.Header().Set("ETag", etag)
		if r.Header.Get("If-None-Match") == etag {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		_, _ = w.Write([]byte(`{"acked_seq":0,"state":{"schema":2,"acked":{}}}`))
	}))
	t.Cleanup(srv.Close)

	client, err := api.New(srv.URL, "tok", "test")
	if err != nil {
		t.Fatal(err)
	}
	store, err := config.Open(filepath.Join(t.TempDir(), "cfg"))
	if err != nil {
		t.Fatal(err)
	}

	return &Syncer{API: client, Store: store, Log: store.NewLog(), AddonDir: addon}
}

func TestSyncRecoversFromFailedWriteAndDeletedDataLuaDespiteETag(t *testing.T) {
	missingAddon := filepath.Join(t.TempDir(), "TigerQuartermaster")
	s := etagSyncer(t, missingAddon)

	// First call fails because the addon folder does not exist yet.
	if _, err := s.RefreshState(context.Background()); !errors.Is(err, ErrNoAddon) {
		t.Fatalf("expected ErrNoAddon, got %v", err)
	}

	// Restore the addon directory and retry with the same client: must write Data.lua, not stop on 304.
	if err := os.MkdirAll(missingAddon, 0o755); err != nil {
		t.Fatal(err)
	}
	res, err := s.RefreshState(context.Background())
	if err != nil || !res.Wrote {
		t.Fatalf("retry after restoring addon dir: res=%+v err=%v", res, err)
	}
	dataPath := filepath.Join(missingAddon, "Data.lua")
	if _, err := os.Stat(dataPath); err != nil {
		t.Fatalf("Data.lua missing after retry: %v", err)
	}

	// Normal follow-up with Data.lua present gets 304 without rewriting.
	res, err = s.RefreshState(context.Background())
	if err != nil || res.Wrote {
		t.Fatalf("unchanged refresh should be 304: res=%+v err=%v", res, err)
	}

	// Delete Data.lua and refresh again: must recreate Data.lua instead of accepting 304.
	if err := os.Remove(dataPath); err != nil {
		t.Fatal(err)
	}
	res, err = s.RefreshState(context.Background())
	if err != nil || !res.Wrote {
		t.Fatalf("refresh after deleting Data.lua: res=%+v err=%v", res, err)
	}
	if _, err := os.Stat(dataPath); err != nil {
		t.Fatalf("Data.lua missing after delete recovery: %v", err)
	}
}

func TestSyncWritesAgainWhenDataLuaWasReplacedBeforeA304(t *testing.T) {
	addon := filepath.Join(t.TempDir(), "TigerQuartermaster")
	if err := os.MkdirAll(addon, 0o755); err != nil {
		t.Fatal(err)
	}
	s := etagSyncer(t, addon)
	dataPath := filepath.Join(addon, "Data.lua")

	if res, err := s.RefreshState(context.Background()); err != nil || !res.Wrote {
		t.Fatalf("first refresh: res=%+v err=%v", res, err)
	}
	if res, err := s.RefreshState(context.Background()); err != nil || res.Wrote {
		t.Fatalf("an unchanged refresh must be a 304: res=%+v err=%v", res, err)
	}

	// An addon reinstall puts a stub in place of Data.lua.
	if err := os.WriteFile(dataPath, []byte("-- stub\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	res, err := s.RefreshState(context.Background())
	if err != nil || !res.Wrote {
		t.Fatalf("refresh after the file was replaced: res=%+v err=%v", res, err)
	}
	if got, _ := os.ReadFile(dataPath); strings.Contains(string(got), "stub") {
		t.Fatalf("the stub stayed in Data.lua")
	}
}

func TestSharedDataFileFollowsTheLastInstallAndVersion(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		query := r.URL.Query()
		key := query.Get("install_id") + "-" + query.Get("addon_version")
		tag := fmt.Sprintf("%q", key)
		w.Header().Set("ETag", tag)
		if r.Header.Get("If-None-Match") == tag {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		fmt.Fprintf(w, `{"acked_seq":0,"state":{"schema":3,"source":%q}}`, key)
	}))
	defer srv.Close()
	client, err := api.New(srv.URL, "tok", "test")
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	store, err := config.Open(filepath.Join(dir, "cfg"))
	if err != nil {
		t.Fatal(err)
	}
	s := &Syncer{API: client, Store: store, Log: store.NewLog(), AddonDir: dir}
	file := filepath.Join(dir, "Saved.lua")
	const a, b = "q8f3k2abcdefghij", "t7a1c2abcdefghij"
	for _, step := range []struct{ install, version string }{
		{a, "0.14.16"}, {b, "0.14.16"}, {a, "0.14.16"}, {a, "0.14.15"}, {a, "0.14.16"},
	} {
		saved := strings.Replace(savedVariablesOf(step.install, 0), "{", `{ ["addon_version"] = "`+step.version+`",`, 1)
		if err := os.WriteFile(file, []byte(saved), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := s.SyncFile(context.Background(), file); err != nil {
			t.Fatal(err)
		}
		data, err := os.ReadFile(filepath.Join(dir, "Data.lua"))
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(data), step.install+"-"+step.version) {
			t.Fatalf("Data.lua is stale after switching to %s on %s", step.install, step.version)
		}
	}
}

func TestAnAckedSeqThatOverflowsSuppressesNoEvent(t *testing.T) {
	saved := strings.Replace(savedVariables(0, 1, 2), `["acked_seq"] = 0,`, `["acked_seq"] = 99999999999999999999,`, 1)

	ob, err := ParseOutbox([]byte(saved))
	if err != nil {
		t.Fatal(err)
	}

	if got, err := Pending(ob.Events, ob.AckedSeq); err != nil || ob.AckedSeq != 0 || len(got) != 2 {
		t.Fatalf("acked %d, pending %d, err %v, want 0 and 2", ob.AckedSeq, len(got), err)
	}
}

func TestParseOutboxRejectsConflictingSameSeqAndKeepsIdenticalDuplicate(t *testing.T) {
	conflicting := `TigerQuartermasterDB = { ["install_id"] = "q8f3k2abcdefghij", ["acked_seq"] = 0, ["outbox"] = {
		{ ["seq"] = 1, ["kind"] = "roster", ["at"] = 1795651200, ["members"] = { { ["name"] = "Alder Stone" } } },
		{ ["seq"] = 1, ["kind"] = "roster", ["at"] = 1795651200, ["members"] = { { ["name"] = "Birch Wood" } } },
	} }`
	if _, err := ParseOutbox([]byte(conflicting)); !errors.Is(err, ErrConflictingSeq) {
		t.Fatalf("conflicting events with the same seq must return ErrConflictingSeq, got %v", err)
	}

	if _, err := Pending([]Event{
		{Seq: 2, Raw: json.RawMessage(`{"seq":2,"kind":"roster","at":1,"a":1}`)},
		{Seq: 2, Raw: json.RawMessage(`{"seq":2,"kind":"roster","at":1,"a":2}`)},
	}, 0); !errors.Is(err, ErrConflictingSeq) {
		t.Fatalf("Pending must return ErrConflictingSeq on conflicting payloads, got %v", err)
	}

	duplicate := `TigerQuartermasterDB = { ["install_id"] = "q8f3k2abcdefghij", ["acked_seq"] = 0, ["outbox"] = {
		{ ["seq"] = 1, ["kind"] = "roster", ["at"] = 1795651200, ["members"] = { { ["name"] = "Alder Stone" } } },
		{ ["seq"] = 1, ["kind"] = "roster", ["at"] = 1795651200, ["members"] = { { ["name"] = "Alder Stone" } } },
	} }`
	ob, err := ParseOutbox([]byte(duplicate))
	if err != nil {
		t.Fatalf("identical duplicate must be accepted: %v", err)
	}
	if len(ob.Events) != 1 || ob.Events[0].Seq != 1 {
		t.Fatalf("expected 1 deduplicated event, got %+v", ob.Events)
	}
}

func TestReadOutboxRejectsOversizedSaveBeforeReading(t *testing.T) {
	path := filepath.Join(t.TempDir(), "TigerQuartermaster.lua")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(lua.MaxSource + 1); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}

	_, err = ReadOutbox(path)
	if !errors.Is(err, ErrSaveTooLarge) {
		t.Fatalf("expected ErrSaveTooLarge before reading, got %v", err)
	}
}

func TestReadOutboxRejectsFileThatChangesDuringRead(t *testing.T) {
	path := filepath.Join(t.TempDir(), "TigerQuartermaster.lua")
	if err := os.WriteFile(path, []byte(savedVariables(0, 1)), 0o644); err != nil {
		t.Fatal(err)
	}

	_, err := readStableFile(path, func() {
		_ = os.WriteFile(path, []byte(savedVariables(0, 1, 2)), 0o644)
	})
	if !errors.Is(err, ErrSaveChanged) {
		t.Fatalf("expected ErrSaveChanged when file changes during read, got %v", err)
	}
}

func TestParseOutboxRejectsMalformedConflictingSameSeq(t *testing.T) {
	raw := []byte(`TigerQuartermasterDB = {
		["install_id"] = "11111111-1111-4111-8111-111111111111",
		["acked_seq"] = 0,
		["outbox"] = {
			{ ["seq"] = 1, ["kind"] = "roster", ["at"] = 600, ["members"] = { "Alice" } },
			{ ["seq"] = 1, ["kind"] = "roster", ["members"] = { "Bob" } },
		},
	}`)

	if _, err := ParseOutbox(raw); !errors.Is(err, ErrConflictingSeq) {
		t.Fatalf("expected ErrConflictingSeq for malformed conflicting duplicate, got %v", err)
	}
}
