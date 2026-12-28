package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"sync/atomic"
	"testing"

	"tigerteam.gg/qm-uploader/internal/app"
	"tigerteam.gg/qm-uploader/internal/config"
)

func TestLegendaryImportSendsOneRaidFromTheOriginalInstall(t *testing.T) {
	const token = "synthetic-officer-token"
	const original = "original-install-01"
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Method != http.MethodPost || r.URL.Path != "/api/addon/legendary/import" || r.Header.Get("Authorization") != "Bearer "+token {
			t.Errorf("unexpected import request: %s %s", r.Method, r.URL.Path)
		}
		var request struct {
			RaidID    int    `json:"raid_id"`
			InstallID string `json:"install_id"`
			Events    []struct {
				RaidID    int    `json:"raid_id"`
				InstallID string `json:"install_id"`
				Seq       int    `json:"seq"`
				RSeq      int    `json:"rseq"`
			} `json:"events"`
		}
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Error(err)
		}
		var sequence []int
		for _, event := range request.Events {
			if event.RaidID != 512 || event.InstallID != original || event.RSeq != event.Seq-5 {
				t.Errorf("event identity changed: %+v", event)
			}
			sequence = append(sequence, event.Seq)
		}
		if request.RaidID != 512 || request.InstallID != original || !reflect.DeepEqual(sequence, []int{7, 9}) {
			t.Errorf("wrong raid or event sequence: %+v", request)
		}
		_, _ = fmt.Fprint(w, `{"outcome":"imported","stored":1,"rejected":1,"raids":[512]}`)
	}))
	t.Cleanup(srv.Close)

	store, err := config.Open(filepath.Join(t.TempDir(), "cfg"))
	if err != nil {
		t.Fatal(err)
	}
	if err := store.SaveConfig(config.Config{Token: token, APIBase: srv.URL}); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "TigerQuartermaster.lua")
	saved := `TigerQuartermasterDB = { ["install_id"] = "original-install-01", ["acked_seq"] = 7, ["outbox"] = {
  { ["raid_id"] = 512, ["install_id"] = "original-install-01", ["seq"] = 7, ["rseq"] = 2, ["kind"] = "roster", ["at"] = 1790000000 },
  { ["raid_id"] = 511, ["install_id"] = "original-install-01", ["seq"] = 8, ["rseq"] = 1, ["kind"] = "roster", ["at"] = 1790000001 },
  { ["raid_id"] = 512, ["install_id"] = "original-install-01", ["seq"] = 9, ["rseq"] = 4, ["kind"] = "raid_end", ["at"] = 1790000002 },
} }`
	if err := os.WriteFile(path, []byte(saved), 0o600); err != nil {
		t.Fatal(err)
	}
	a := &app.App{Store: store}
	var output bytes.Buffer
	if code := importLegendary(context.Background(), a, []string{"--raid", "512", "--saved-file", path}, &output); code != 0 {
		t.Fatalf("import exit code %d: %s", code, output.String())
	}
	if calls.Load() != 1 || output.String() != "Raid 512. Stored 1. Refused 1.\n" {
		t.Fatalf("unexpected result: %d requests, %s", calls.Load(), output.String())
	}
	if code := importLegendary(context.Background(), a, []string{"--raid", "510", "--saved-file", path}, &output); code != 1 || calls.Load() != 1 {
		t.Fatalf("empty import: exit %d, %d requests", code, calls.Load())
	}
}
