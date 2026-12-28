package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/app"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/ledgerdata"
	"tigerteam.gg/qm-uploader/internal/wow"
)

// The manual `qm-uploader sync` refreshes the loot lists, as a full pass of the watcher does (addon/SYNC.md).
func TestManualSyncRefreshesTheLedger(t *testing.T) {
	const token = "officer-device-token"

	var ledgerCalls atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+token {
			w.WriteHeader(http.StatusUnauthorized)

			return
		}

		switch r.URL.Path {
		case "/api/addon/state":
			_, _ = w.Write([]byte(`{"acked_seq":0,"state":{"schema":1,"acked_seq":0,"guild":"Tiger Team"}}`))
		case "/api/addon/ledger":
			ledgerCalls.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"schema":1,"revision":"l1-` + strings.Repeat("3", 64) + `","you":"m1","season":{"name":"Season 3"},"prized_items":0,` +
				`"ledgers":{"ordinary":[],"prized":[],"offspec":[]},"awards":[],"awards_total":0}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	store, err := config.Open(filepath.Join(t.TempDir(), "cfg"))
	if err != nil {
		t.Fatal(err)
	}

	client := filepath.Join(t.TempDir(), "_classic_beta_")

	if err := os.MkdirAll(wow.AddonDir(client), 0o755); err != nil {
		t.Fatal(err)
	}

	if err := store.SaveConfig(config.Config{Token: token, Member: "Alder", InstallName: "pc", WoWPath: client, APIBase: srv.URL}); err != nil {
		t.Fatal(err)
	}

	a := &app.App{
		Store: store, Log: store.NewLog(), Version: "0.8.0", GOOS: "linux", GOARCH: "amd64",
		Env:       wow.Env{GOOS: "linux", Home: t.TempDir(), Getenv: func(string) string { return "" }},
		Now:       func() time.Time { return time.Unix(1795651200, 0) },
		NewClient: func(cfg config.Config) (*api.Client, error) { return api.New(cfg.APIBase, cfg.Token, "test") },
	}

	if code := syncOnce(context.Background(), a); code != 0 {
		t.Fatalf("sync exit code %d", code)
	}

	file, err := os.ReadFile(filepath.Join(wow.AddonDir(client), ledgerdata.File))

	if err != nil || ledgerCalls.Load() != 1 || !strings.Contains(string(file), `["name"] = "Season 3"`) {
		t.Fatalf("the manual sync did not write the loot lists (%d calls, %v)", ledgerCalls.Load(), err)
	}
}
