package syncer

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"tigerteam.gg/qm-uploader/internal/api"
)

func TestLegendaryRenderRaidPackage(t *testing.T) {
	source := os.Getenv("QM_LEGENDARY_STATE")

	if source == "" {
		t.Skip("The SQLite test supplies the fixture.")
	}

	state, err := os.ReadFile(source)

	if err != nil {
		t.Fatal(err)
	}

	data, err := RenderData(state, nil)

	if err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(os.Getenv("QM_LEGENDARY_DATA"), data, 0600); err != nil {
		t.Fatal(err)
	}
}

func TestLegendaryExportSavedRaidPayload(t *testing.T) {
	saved := os.Getenv("QM_LEGENDARY_SAVED")

	if saved == "" {
		t.Skip("The Lua save and SQLite test supply the fixture.")
	}

	out, err := ReadOutbox(saved)

	if err != nil || out.Skipped != 0 {
		t.Fatalf("ReadOutbox failed: %v", err)
	}

	pending, err := Pending(out.Events, out.AckedSeq)
	if err != nil {
		t.Fatalf("Pending failed: %v", err)
	}
	batch := FirstBatch(pending, MaxBatchEvents, MaxBatchBytes)

	if len(batch) == 0 || len(batch) != len(out.Events) {
		t.Fatal("The fixture must fit in one pending batch.")
	}

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodPost || request.URL.Path != "/api/addon/sync" {
			http.NotFound(w, request)
			return
		}

		body, readErr := io.ReadAll(request.Body)

		if readErr != nil {
			http.Error(w, readErr.Error(), http.StatusBadRequest)
			return
		}

		if writeErr := os.WriteFile(os.Getenv("QM_LEGENDARY_PAYLOAD"), body, 0600); writeErr != nil {
			http.Error(w, writeErr.Error(), http.StatusInternalServerError)
			return
		}
		if writeErr := os.WriteFile(os.Getenv("QM_LEGENDARY_PAYLOAD")+".encoding", []byte(request.Header.Get("Content-Encoding")), 0600); writeErr != nil {
			http.Error(w, writeErr.Error(), http.StatusInternalServerError)
			return
		}

		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"acked_seq":0,"state":{}}`)
	}))
	defer server.Close()
	client, err := api.New(server.URL, "synthetic", "Legendary test")

	if err != nil {
		t.Fatal(err)
	}

	if _, err := client.Sync(context.Background(), out.InstallID, Raws(batch), out.AddonVersion); err != nil {
		t.Fatal(err)
	}
}

func TestLegendarySavedFilePreservesRaidEventsAndWriterVersion(t *testing.T) {
	out, err := ParseOutbox([]byte(`TigerQuartermasterDB = {
		["schema"] = 2,
		["install_id"] = "synthetic-officer",
		["addon_version"] = "0.14.16",
		["outbox"] = {
			{ ["seq"] = 4, ["at"] = 1797354000, ["kind"] = "chain_offer", ["rseq"] = 3, ["raid_id"] = 512, ["snapshot_id"] = "snapshot-512",
			  ["copy_key"] = "512:Creature-one:266151:1", ["chain_id"] = 1, ["offer_no"] = 1, ["code"] = "AB23" },
			{ ["seq"] = 5, ["at"] = 1797354200, ["kind"] = "raid_end", ["rseq"] = 4, ["final_rseq"] = 4, ["copies"] = {}, ["handoffs"] = {} },
		},
	}`))
	if err != nil || out.AddonVersion != "0.14.16" || len(out.Events) != 2 {
		t.Fatalf("read outbox: %+v, %v", out, err)
	}
	for i, fragment := range []string{`"copy_key":"512:Creature-one:266151:1"`, `"copies":[],"final_rseq":4,"handoffs":[]`} {
		if !strings.Contains(string(out.Events[i].Raw), fragment) {
			t.Fatalf("event %d: %s", i, out.Events[i].Raw)
		}
	}
}

func TestRenderLegendaryPackageDropsAssignments(t *testing.T) {
	live := json.RawMessage(`{"schema":3,"min_writer_version":"0.14.16","snapshot":{"id":"snapshot-512","version":3},
		"chains":[{"id":1,"precursor_id":266151,"possession_ids":[266151,266152,266153],"candidates":[{"member_id":"synthetic","main":"Alder"}]}],
		"unreported_raids":[511],"raid_reports":[{"raid_id":510,"state":"reported_with_gap","writers":[]}],
		"assignments":[{"item_id":19019,"member":"Alder"}]}`)
	got, err := RenderData(live, map[string]int64{"synthetic-officer": 4})
	if err != nil {
		t.Fatal(err)
	}
	for _, fragment := range []string{`["schema"] = 3`, `["min_writer_version"] = "0.14.16"`, `["id"] = "snapshot-512"`,
		`["precursor_id"] = 266151`, `["main"] = "Alder"`, `["possession_ids"]`, `["unreported_raids"]`,
		`["state"] = "reported_with_gap"`, `["synthetic-officer"] = 4`} {
		if !strings.Contains(string(got), fragment) {
			t.Errorf("missing %s in %s", fragment, got)
		}
	}
	if strings.Contains(string(got), "assignments") {
		t.Fatalf("retired assignment field reached the addon: %s", got)
	}
}
